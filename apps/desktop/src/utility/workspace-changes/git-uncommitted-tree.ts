import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readlink, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'

import {
  WORKSPACE_FILE_BYTES,
  WORKSPACE_CHANGE_FILES,
  WORKSPACE_PREVIEW_BYTES,
  WORKSPACE_ROUND_BYTES,
  gitOidSchema,
} from '@pact/contracts'
import { compareUtf8Path } from '@pact/persistence'

import {
  batchCheckObjectSizes,
  computeGitBlobOid,
  GitObjectMissingError,
  GitRoundBudgetError,
  hasSymlinkAncestor,
  isEnoentOrEnotdir,
  isProtectedLiveDbPath,
  parseNullDelimitedStrings,
  readBlobBytes,
  resolveHeadSubtreeOid,
  revParseQuiet,
  type ProtectedLiveDbScope,
  type VerifiedGitRoot,
} from './git-checkpoint-store'
import {
  HASH_CONCURRENCY,
  hasTrackedProtectedDbInHead,
  METADATA_OUTPUT_BYTES,
  parseLsTreeEntriesZ,
  runBoundedPool,
  stripRepoPrefix,
  verifyLiveBlobOids,
  verifyScopeNotRedirected,
} from './git-raw-snapshot-helpers'
import {
  CancellableSemaphore,
  readEffectiveUncommittedGitConfig,
  readRepoDriverDisableArgs,
  workspaceGitBuffer,
  type EffectiveUncommittedGitConfig,
} from './workspace-git'
import { validateSafeRelativePath, WorkspaceChangeError } from './workspace-restore-engine'

export interface LiveTreeContext {
  verifyRawEntries?: boolean
  initialHeadCommitOid?: string | null
  verifiedRoot: VerifiedGitRoot
  storageRoot: string
  protectedDb: ProtectedLiveDbScope
  signal: AbortSignal
}

export function fileSignature(info: BigIntStats): string {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')
}

// Bound simultaneously retained conversion buffers across full captures and large direct reads.
// Small interactive reads can proceed while a full capture is waiting for Git.
const conversionSlots = new CancellableSemaphore(
  2,
  32,
  () => new WorkspaceChangeError('WORKSPACE_BUSY', 'Too many pending working tree comparisons.'),
  () => new WorkspaceChangeError('TIMEOUT', 'Working tree comparison cancelled.'),
)

const LIVE_PREVIEW_READ_CHUNK_BYTES = 64 * 1024

function isBoundedOpenFallbackError(error: unknown): boolean {
  if (isEnoentOrEnotdir(error)) return true
  if (!error || typeof error !== 'object' || !('code' in error)) return false
  const code = error.code
  return code === 'ELOOP' || code === 'ENXIO' || code === 'EAGAIN' || code === 'EISDIR'
}

/**
 * Safely reads a single regular file up to `maxBytes` using `O_NOFOLLOW | O_NONBLOCK`,
 * re-verifying `(dev, ino)` and `protectedDb` on the opened file descriptor and checking
 * `AbortSignal` per chunk so concurrent symlink swaps, FIFOs, or growing files cannot bypass
 * boundaries or buffer unbounded bytes. Digest-only reads reuse a single chunk and return no payload.
 */
export async function readBoundedLiveRegularFile(
  scopeRoot: string,
  safePath: string,
  absPath: string,
  expectedInfo: BigIntStats,
  protectedDb: ProtectedLiveDbScope,
  maxBytes: number,
  signal: AbortSignal,
  onChunk?: (chunk: Buffer) => void,
  digestOnly = false,
): Promise<{ kind: 'ok'; bytes: Buffer } | { kind: 'too_large' } | { kind: 'fallback' }> {
  signal.throwIfAborted()
  if (await hasSymlinkAncestor(scopeRoot, safePath, new Map())) {
    return { kind: 'fallback' }
  }
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(
      absPath,
      constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0),
    )
  } catch (error) {
    if (isBoundedOpenFallbackError(error)) return { kind: 'fallback' }
    throw error
  }
  try {
    signal.throwIfAborted()
    const st = await handle.stat({ bigint: true })
    if (
      !st.isFile() ||
      (digestOnly && st.nlink !== 1n) ||
      fileSignature(st) !== fileSignature(expectedInfo) ||
      isProtectedLiveDbPath(absPath, protectedDb, st)
    ) {
      return { kind: 'fallback' }
    }
    if (st.size > BigInt(maxBytes)) return { kind: 'too_large' }
    const expectedSize = Number(st.size)
    const buffer = Buffer.allocUnsafe(digestOnly ? LIVE_PREVIEW_READ_CHUNK_BYTES : expectedSize)
    let offset = 0
    while (offset < expectedSize) {
      signal.throwIfAborted()
      const start = digestOnly ? 0 : offset
      // oxlint-disable-next-line no-await-in-loop -- Bounded sequential 64 KiB descriptor reads enforce AbortSignal and maxBytes.
      const { bytesRead } = await handle.read(
        buffer,
        start,
        Math.min(LIVE_PREVIEW_READ_CHUNK_BYTES, expectedSize - offset),
        offset,
      )
      if (bytesRead === 0) return { kind: 'fallback' }
      onChunk?.(buffer.subarray(start, start + bytesRead))
      offset += bytesRead
    }
    signal.throwIfAborted()
    const afterSt = await handle.stat({ bigint: true })
    if (afterSt.size > BigInt(maxBytes)) return { kind: 'too_large' }
    // An atomic rename can leave a stable but detached descriptor.
    const named = await lstat(absPath, { bigint: true }).catch(() => undefined)
    if (
      !named ||
      fileSignature(named) !== fileSignature(st) ||
      fileSignature(afterSt) !== fileSignature(st) ||
      (await hasSymlinkAncestor(scopeRoot, safePath, new Map()))
    ) {
      return { kind: 'fallback' }
    }
    return { kind: 'ok', bytes: digestOnly ? Buffer.alloc(0) : buffer }
  } finally {
    await handle.close().catch(() => undefined)
  }
}

const ATTRIBUTES = ['filter', 'text', 'eol', 'crlf', 'ident', 'working-tree-encoding'] as const
type Attributes = Record<(typeof ATTRIBUTES)[number], string>

export async function readUncommittedAttributes(
  root: VerifiedGitRoot,
  paths: readonly string[],
  signal: AbortSignal,
  extraArgs: readonly string[] = [],
  cleanGitDir?: string,
): Promise<Map<string, Attributes>> {
  const result = new Map<string, Attributes>()
  // Git emits one path per attribute. Bound both the input count and repeated path bytes.
  for (let start = 0; start < paths.length;) {
    let stdin = ''
    const first = start
    let bytes = 0
    while (start < paths.length && start - first < 1024 && bytes < 384 * 1024) {
      const path = root.repoPrefix + paths[start++]! + '\0'
      stdin += path
      bytes += Buffer.byteLength(path)
    }
    // oxlint-disable-next-line no-await-in-loop -- Only one bounded attribute batch in memory.
    const { stdout } = await workspaceGitBuffer(
      [
        ...(cleanGitDir ? ['--git-dir', cleanGitDir, '--work-tree', root.topLevel] : []),
        '-c',
        'attr.tree=',
        'check-attr',
        ...extraArgs,
        '--stdin',
        '-z',
        ...ATTRIBUTES,
      ],
      root.topLevel,
      signal,
      {
        stdin,
        maxOutputBytes: METADATA_OUTPUT_BYTES,
        ...(cleanGitDir
          ? {
              env: {
                GIT_OBJECT_DIRECTORY: root.gitObjectsDir,
                GIT_INDEX_FILE: join(root.gitDir, 'index'),
              },
            }
          : {}),
      },
    )
    const fields = stdout.toString('utf8').split('\0')
    let i = 0
    for (const path of paths.slice(first, start)) {
      const value = (key: keyof Attributes) => {
        if (
          fields[i++] !== root.repoPrefix + path ||
          fields[i++] !== key ||
          fields[i] === undefined
        )
          throw new Error('Invalid Git attribute response.')
        return fields[i++]!
      }
      result.set(path, {
        filter: value('filter'),
        text: value('text'),
        eol: value('eol'),
        crlf: value('crlf'),
        ident: value('ident'),
        'working-tree-encoding': value('working-tree-encoding'),
      })
    }
    if (i !== fields.length - 1 || fields[i] !== '')
      throw new Error('Incomplete Git attribute response.')
  }
  return result
}

export function attributeEnabled(value: string): boolean {
  return value !== 'unset' && value !== 'unspecified'
}

const LFS_VERSION = 'version https://git-lfs.github.com/spec/v1'
export function parseLfsPointer(bytes: Buffer) {
  if (!possiblePointerSize(bytes.length)) return null
  const lines = bytes.toString('latin1').split('\n')
  if (lines.shift() !== LFS_VERSION || lines.pop() !== '') return null
  const size = /^size (0|[1-9][0-9]*)$/u.exec(lines.pop() ?? '')
  const oid = /^oid sha256:([0-9a-f]{64})$/u.exec(lines.pop() ?? '')
  if (!size || !oid || !Number.isSafeInteger(Number(size[1]))) return null
  let previous = ''
  for (const line of lines) {
    const key = /^(ext-[0-9]-[A-Za-z0-9_.-]+) sha256:[0-9a-f]{64}$/u.exec(line)?.[1]
    if (!key || key <= previous || key >= 'oid') return null
    previous = key
  }
  return { sha256: oid[1]!, size: Number(size[1]), extended: lines.length > 0 }
}

type CleanEolPolicy = 'none' | 'forced' | 'auto'
function cleanEolPolicy(attrs: Attributes, cfg: EffectiveUncommittedGitConfig): CleanEolPolicy {
  for (const value of [attrs.text, attrs.crlf]) {
    if (value === 'unset') return 'none'
    if (value === 'set' || value === 'input') return 'forced'
    if (value === 'auto') return 'auto'
  }
  if (attrs.eol === 'lf' || attrs.eol === 'crlf') return 'forced'
  return cfg.autocrlf === 'false' ? 'none' : 'auto'
}

// Git convert.c gather_stats. CRLF, LF and the terminal DOS EOF don't count as printable.
class TextStats {
  private printable = 0
  private nonprintable = 0
  private last = -1
  private binary = false
  private crlf = false

  update(bytes: Buffer) {
    if (this.binary) return
    for (const byte of bytes) {
      if (byte === 0 || (this.last === 13 && byte !== 10)) {
        this.binary = true
        return
      }
      if (byte === 10) {
        if (this.last === 13) this.crlf = true
      } else if (byte !== 13) {
        if (byte === 127 || (byte < 32 && byte !== 8 && byte !== 9 && byte !== 12 && byte !== 27))
          this.nonprintable++
        else this.printable++
      }
      this.last = byte
    }
  }

  hasTextCrlf() {
    return (
      this.crlf &&
      !this.binary &&
      this.last !== 13 &&
      this.printable >> 7 >= this.nonprintable - Number(this.last === 26)
    )
  }
}

function decodeWorkingTree(bytes: Buffer, encoding: string): Buffer | null {
  if (!attributeEnabled(encoding) || /^utf-8$/iu.test(encoding) || !bytes.length) return bytes
  const name = encoding.toUpperCase()
  if (!/^UTF-16(?:(?:LE|BE)(?:-BOM)?)?$/u.test(name) || bytes.length % 2) return null
  const bom = bytes.readUInt16BE()
  const hasBom = bom === 0xfeff || bom === 0xfffe
  const little = name === 'UTF-16' ? bom === 0xfffe : name.startsWith('UTF-16LE')
  if (name === 'UTF-16' || name.endsWith('-BOM')) {
    if (!hasBom || little !== (bom === 0xfffe)) return null
  } else if (hasBom) return null
  let text: string
  try {
    text = new TextDecoder(little ? 'utf-16le' : 'utf-16be', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
  if (Buffer.byteLength(text) > WORKSPACE_FILE_BYTES)
    throw new GitRoundBudgetError('The decoded working tree file exceeds 64 MiB.')
  return Buffer.from(text)
}

export function collapseCrlf(bytes: Buffer): Buffer {
  let write = 0
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10) continue
    bytes[write++] = bytes[i]!
  }
  return bytes.subarray(0, write)
}

function collapseIdent(bytes: Buffer): Buffer {
  let start = 0
  let write = 0
  while (start < bytes.length) {
    const id = bytes.indexOf('$Id:', start)
    if (id < 0) break
    let end = id + 4
    while (end < bytes.length && bytes[end] !== 10 && bytes[end] !== 36) end++
    if (bytes[end] !== 36) {
      write += bytes.copy(bytes, write, start, end)
    } else {
      write += bytes.copy(bytes, write, start, id + 3)
      bytes[write++] = 36
    }
    start = end
    if (bytes[end] === 36) start++
  }
  write += bytes.copy(bytes, write, start)
  return bytes.subarray(0, write)
}

interface Entry {
  mode: string
  oid: string
}
interface Candidate {
  head?: Entry
  index?: Entry
  headPointer?: Pointer
  unmerged?: boolean
  worktreeIgnored?: boolean
  live: boolean
}
interface ComparisonContext {
  root: VerifiedGitRoot
  cfg: EffectiveUncommittedGitConfig
  oidLength: number
  signal: AbortSignal
  indexCrlf: Map<string, Promise<boolean> | { deferredSize: number }>
}

// Consumers retain only derived values, never slices of the batch buffer.
async function readBlobBatch(
  { root, signal }: ComparisonContext,
  oids: string[],
  sizes: ReadonlyMap<string, number>,
  consume: (oid: string, bytes: Buffer) => void,
) {
  const { stdout } = await workspaceGitBuffer(['cat-file', '--batch'], root.topLevel, signal, {
    stdin: oids.join('\n') + '\n',
    maxOutputBytes: METADATA_OUTPUT_BYTES,
  })
  let offset = 0
  for (const oid of oids) {
    const size = sizes.get(oid)!
    const header = Buffer.from(oid + ' blob ' + size + '\n')
    const start = offset + header.length
    const end = start + size
    if (!stdout.subarray(offset, start).equals(header) || stdout[end] !== 10)
      throw new Error('Invalid Git blob batch record.')
    signal.throwIfAborted()
    consume(oid, stdout.subarray(start, end))
    offset = end + 1
  }
  if (offset !== stdout.length) throw new Error('Unexpected Git blob batch trailer.')
}

const BATCH_BLOB_BYTES = 3.5 * 1024 * 1024

async function prefetchIndexCrlf(ctx: ComparisonContext, indexOids: Set<string>) {
  if (!indexOids.size) return
  const { root, signal, indexCrlf } = ctx
  const sizes = await batchCheckObjectSizes(root.topLevel, [...indexOids], signal)
  const batches: string[][] = []
  let batch: string[] = []
  let bytes = 0
  for (const oid of indexOids) {
    const size = sizes.get(oid)
    if (size === undefined) throw new GitObjectMissingError('Missing Git index blob.')
    if (size > BATCH_BLOB_BYTES) {
      // Defer both streaming and the file limit check until this path needs conversion.
      indexCrlf.set(oid, { deferredSize: size })
      continue
    }
    const recordBytes = size + 96 // SHA-256 header, decimal size and both line feeds.
    if (bytes + recordBytes > METADATA_OUTPUT_BYTES) {
      batches.push(batch)
      batch = []
      bytes = 0
    }
    batch.push(oid)
    bytes += recordBytes
  }
  if (batch.length) batches.push(batch)
  await runBoundedPool(batches, 2, signal, (oids) =>
    readBlobBatch(ctx, oids, sizes, (oid, blob) => {
      const stats = new TextStats()
      stats.update(blob)
      indexCrlf.set(oid, Promise.resolve(stats.hasTextCrlf()))
    }),
  )
}

function hasIndexCrlf(ctx: ComparisonContext, oid: string): Promise<boolean> {
  const cached = ctx.indexCrlf.get(oid)
  if (cached instanceof Promise) return cached
  const scan = async () => {
    const { root, signal } = ctx
    const size =
      cached?.deferredSize ?? (await batchCheckObjectSizes(root.topLevel, [oid], signal)).get(oid)
    if (size === undefined) throw new GitObjectMissingError('Missing Git index blob.')
    if (size > WORKSPACE_FILE_BYTES) throw new GitRoundBudgetError('The index blob exceeds 64 MiB.')
    const stats = new TextStats()
    let read = 0
    await workspaceGitBuffer(['cat-file', 'blob', oid], root.topLevel, signal, {
      consumeStdout: async (chunks, readSignal) => {
        for await (const chunk of chunks) {
          readSignal.throwIfAborted()
          read += chunk.length
          if (read > size) throw new Error('Unexpected Git index blob length.')
          stats.update(chunk)
        }
      },
    })
    if (read !== size) throw new Error('Incomplete Git index blob.')
    return stats.hasTextCrlf()
  }
  const pending = scan()
  ctx.indexCrlf.set(oid, pending)
  return pending
}

async function cleanText(
  ctx: ComparisonContext,
  attrs: Attributes,
  index: Entry | undefined,
  raw: Buffer,
) {
  let bytes = decodeWorkingTree(raw, attrs['working-tree-encoding'])
  if (!bytes) return raw
  const policy = cleanEolPolicy(attrs, ctx.cfg)
  if (policy !== 'none' && bytes.includes('\r\n')) {
    let convert = policy === 'forced'
    if (!convert) {
      const stats = new TextStats()
      stats.update(bytes)
      convert =
        stats.hasTextCrlf() &&
        (!index || index.mode === '160000' || !(await hasIndexCrlf(ctx, index.oid)))
    }
    if (convert) bytes = collapseCrlf(bytes)
  }
  if (attrs.ident === 'set') bytes = collapseIdent(bytes)
  return bytes
}

function effectiveMode(cfg: EffectiveUncommittedGitConfig, info: BigIntStats, entry: Candidate) {
  const staged = entry.unmerged ? undefined : entry.index?.mode
  if (!cfg.symlinks && (staged ?? entry.head?.mode) === '120000') return '120000'
  if (cfg.fileMode) return (Number(info.mode) & 0o100) !== 0 ? '100755' : '100644'
  if (staged === '100644' || staged === '100755') return staged
  return entry.head?.mode === '100755' ? '100755' : '100644'
}

type Pointer = ReturnType<typeof parseLfsPointer>
function possiblePointerSize(size: number) {
  return size >= 126 && size < 1024
}

export async function readHeadPointer(
  topLevel: string,
  oid: string,
  signal: AbortSignal,
  size: number,
): Promise<Pointer> {
  return possiblePointerSize(size)
    ? parseLfsPointer(await readBlobBytes(topLevel, oid, signal, 1024))
    : null
}

// A materialized checkout can report thousands of candidates. Never spawn a pair of
// cat-file children per payload or read an arbitrary historical binary to test for a pointer.
async function readBatchPointers(ctx: ComparisonContext, entries: Candidate[]) {
  if (!entries.length) return
  const { root, signal } = ctx
  const oids = [...new Set(entries.map((entry) => entry.head!.oid))]
  const sizes = await batchCheckObjectSizes(root.topLevel, oids, signal)
  const possible = oids.filter((oid) => {
    const size = sizes.get(oid)
    if (size === undefined) throw new GitObjectMissingError('Missing Git HEAD blob.')
    return possiblePointerSize(size)
  })
  if (!possible.length) return
  const pointers = new Map<string, Pointer>()
  await readBlobBatch(ctx, possible, sizes, (oid, bytes) => {
    pointers.set(oid, parseLfsPointer(bytes))
  })
  for (const entry of entries) entry.headPointer = pointers.get(entry.head!.oid) ?? null
}

interface RawOverride {
  rawBytes: number
  rawSha256: string
  rawEntry?: Entry
  rawCrlf?: boolean
  effectiveMode: string
  signature: string
  isLfs: boolean
  isBinaryPayload: boolean
  materialized: boolean
  pointerEdit: boolean
  hasHeadPointer: boolean
}

export function resolveVerifiedRawMode(
  platform: NodeJS.Platform,
  diskMode: number,
  head: Entry | undefined,
  rawOid: string,
) {
  const executable =
    platform === 'win32' ? head?.mode === '100755' && head.oid === rawOid : (diskMode & 0o111) !== 0
  return executable ? '100755' : '100644'
}

// Only previews retain the original bytes. List capture may compact CRLF and ident in-place.
async function compareRegular(
  ctx: ComparisonContext,
  path: string,
  entry: Candidate,
  attrs: Attributes,
  info: BigIntStats,
  protectedDb: ProtectedLiveDbScope,
  retainRaw: boolean,
  verifyRawEntries = false,
) {
  const { root, signal } = ctx
  const hash = createHash('sha256')
  const read = await readBoundedLiveRegularFile(
    root.scopeRoot,
    path,
    join(root.scopeRoot, path),
    info,
    protectedDb,
    WORKSPACE_FILE_BYTES,
    signal,
    (chunk) => hash.update(chunk),
  )
  if (read.kind !== 'ok') throw drift()
  const raw = read.bytes
  // Conversion below may compact the buffer in place. Only closing recordings need raw Git identity.
  const rawOid = verifyRawEntries ? computeGitBlobOid(raw, ctx.oidLength) : undefined
  const rawEntry = rawOid
    ? {
        oid: rawOid,
        mode: resolveVerifiedRawMode(process.platform, Number(info.mode), entry.head, rawOid),
      }
    : undefined
  const rawCrlf = verifyRawEntries && raw.includes('\r\n') && !raw.includes(0)
  const rawSha256 = hash.digest('hex')
  const mode = entry.worktreeIgnored ? entry.index!.mode : effectiveMode(ctx.cfg, info, entry)
  const regularHead = entry.head?.mode === '100644' || entry.head?.mode === '100755'
  const pointerEdit = parseLfsPointer(raw) !== null
  const lfs = mode !== '120000' && attrs.filter === 'lfs'
  const headPointer = entry.headPointer
  let bytes = raw
  let oid: string | undefined
  const isLfs = lfs && (!regularHead || !!headPointer || pointerEdit)
  const materialized = isLfs && !pointerEdit && raw.length !== 0
  if (entry.worktreeIgnored) oid = entry.index!.oid
  else if (materialized && !headPointer?.extended) {
    if (headPointer?.size === raw.length && headPointer.sha256 === rawSha256) oid = entry.head!.oid
    else bytes = Buffer.from(`${LFS_VERSION}\noid sha256:${rawSha256}\nsize ${raw.length}\n`)
  } else if (mode !== '120000' && !lfs) {
    bytes = await cleanText(ctx, attrs, entry.index, retainRaw ? Buffer.from(raw) : raw)
  }
  oid ??= rawEntry && bytes === raw ? rawEntry.oid : computeGitBlobOid(bytes, ctx.oidLength)
  const metadata: RawOverride = {
    rawBytes: raw.length,
    rawSha256,
    ...(rawEntry ? { rawEntry, rawCrlf } : {}),
    effectiveMode: mode,
    signature: fileSignature(info),
    isLfs,
    materialized,
    pointerEdit,
    hasHeadPointer: !!headPointer,
    isBinaryPayload: isLfs && (raw.includes(0) || !isUtf8(raw)),
  }
  return {
    unchanged: oid === entry.head?.oid && mode === entry.head.mode,
    mode,
    oid,
    bytes,
    raw,
    metadata,
    headPointer,
  }
}

function drift() {
  return new WorkspaceChangeError(
    'CONFLICT',
    'The working tree or Git index changed. Refresh the diff and try again.',
  )
}

async function statIfPresent(path: string) {
  try {
    return await lstat(path, { bigint: true })
  } catch (error) {
    if (!isEnoentOrEnotdir(error)) throw error
    return null
  }
}

async function indexSignature(root: VerifiedGitRoot) {
  const index = await statIfPresent(join(root.gitDir, 'index'))
  if (index && !index.isFile()) throw drift()
  return index && fileSignature(index)
}

function ignoresWorktree(tag: string | undefined) {
  return tag !== 'H' && tag !== 'M' && tag !== 'C'
}

async function readSingleIndex(
  root: VerifiedGitRoot,
  path: string,
  signal: AbortSignal,
): Promise<Candidate> {
  const listed = await workspaceGitBuffer(
    [
      '--literal-pathspecs',
      '-c',
      'core.untrackedCache=false',
      'ls-files',
      '-v', // Lowercase tags expose assume-unchanged entries.
      '--stage',
      '--others',
      '--exclude-standard',
      '-z',
      '--',
      path,
    ],
    root.scopeRoot,
    signal,
    { trustRoot: root.topLevel, maxOutputBytes: 64 * 1024 },
  )
  const entry: Candidate = { live: false }
  for (const token of parseNullDelimitedStrings(listed.stdout)) {
    if (token.startsWith('? ')) {
      if (token.slice(2) === path) entry.live = true
      continue
    }
    const tab = token.indexOf('\t')
    if (tab < 0 || token.slice(tab + 1) !== path) continue
    const [tag, mode, oid, stage] = token.slice(0, tab).split(' ')
    if (ignoresWorktree(tag)) entry.worktreeIgnored = true
    entry.live = true
    if (stage !== '0') entry.unmerged = true
    if (mode && (stage === '0' || stage === '2'))
      entry.index = { mode, oid: gitOidSchema.parse(oid) }
  }
  return entry
}

type SingleComparison =
  | { kind: 'fallback' | 'too_large' | 'unchanged' | 'unavailable_not_recorded' }
  | { kind: 'changed'; raw: Buffer | null; hidePointer: boolean; beforeSize: number }

export async function compareSingleUncommittedFile(
  input: LiveTreeContext & { side: 'before' | 'after' },
  path: string,
  head: Entry | undefined,
  headCommitOid: string | null,
): Promise<SingleComparison> {
  const { verifiedRoot: root, protectedDb, signal } = input
  const index = await indexSignature(root)
  const abs = join(root.scopeRoot, path)
  const compare = async (): Promise<SingleComparison> => {
    if (await hasSymlinkAncestor(root.scopeRoot, path, new Map())) return { kind: 'fallback' }
    const info = await statIfPresent(abs)
    if (info && !info.isFile()) return { kind: 'fallback' }
    const entry = await readSingleIndex(root, path, signal)
    const protectedFile = isProtectedLiveDbPath(abs, protectedDb, info ?? undefined)
    if (!entry.worktreeIgnored && (!info || protectedFile)) entry.live = false
    if (
      entry.worktreeIgnored &&
      entry.index &&
      head?.mode === entry.index.mode &&
      head.oid === entry.index.oid
    )
      return { kind: 'unchanged' }
    if ((!entry.live || (entry.worktreeIgnored && !entry.index)) && !head)
      return { kind: 'unchanged' }
    const beforeSize = head
      ? (await batchCheckObjectSizes(root.topLevel, [head.oid], signal)).get(head.oid)
      : 0
    if (beforeSize === undefined) throw new GitObjectMissingError('Missing Git HEAD blob.')
    if (
      !entry.worktreeIgnored &&
      head &&
      (beforeSize > WORKSPACE_FILE_BYTES || (info && info.size > BigInt(WORKSPACE_FILE_BYTES)))
    )
      return { kind: 'fallback' }
    const pointer = head ? await readHeadPointer(root.topLevel, head.oid, signal, beforeSize) : null
    if (entry.worktreeIgnored && entry.index && input.side === 'after') {
      if (!info || protectedFile) return { kind: 'unavailable_not_recorded' }
      const read = await readBoundedLiveRegularFile(
        root.scopeRoot,
        path,
        abs,
        info,
        protectedDb,
        WORKSPACE_PREVIEW_BYTES,
        signal,
      )
      if (read.kind !== 'ok') return read
      return { kind: 'changed', raw: read.bytes, hidePointer: !!pointer, beforeSize }
    }
    if (entry.worktreeIgnored || !info || !entry.live) {
      return { kind: 'changed', raw: null, hidePointer: !!pointer, beforeSize }
    }
    if (info.size > BigInt(WORKSPACE_FILE_BYTES)) return { kind: 'too_large' }
    if (head) entry.head = head
    entry.headPointer = pointer
    const attrs = await readUncommittedAttributes(root, [path], signal)
    const cfg = await readEffectiveUncommittedGitConfig(root.topLevel, signal)
    if (effectiveMode(cfg, info, entry) === '120000') return { kind: 'fallback' }
    const small = info.size <= BigInt(WORKSPACE_PREVIEW_BYTES)
    const retainRaw = input.side === 'after' && small
    const oidLength =
      head?.oid.length ??
      entry.index?.oid.length ??
      headCommitOid?.length ??
      (await unbornOidLength(root, signal))
    const evaluate = () =>
      compareRegular(
        {
          root,
          cfg,
          signal,
          oidLength,
          indexCrlf: new Map(),
        },
        path,
        entry,
        attrs.get(path)!,
        info,
        protectedDb,
        retainRaw,
      )
    const compared = small ? await evaluate() : await conversionSlots.run(signal, evaluate)
    if (compared.unchanged) return { kind: 'unchanged' }
    if (!small && input.side === 'after') return { kind: 'too_large' }
    return {
      kind: 'changed',
      raw: retainRaw ? compared.raw : null,
      hidePointer: !!compared.headPointer && !compared.metadata.pointerEdit,
      beforeSize,
    }
  }
  const result = await compare()
  if (index !== (await indexSignature(root))) throw drift()
  return result
}

function statusCandidates(stdout: Buffer, prefix: string) {
  const records = new TextDecoder('utf-8', { fatal: true }).decode(stdout).split('\0')
  const candidates = new Map<string, Candidate>()
  function get(raw: string): Candidate | null {
    const path = stripRepoPrefix(raw.replace(/\/$/u, ''), prefix)
    if (!path) return null
    validateSafeRelativePath(path)
    const candidate = candidates.get(path) ?? { live: false }
    candidates.set(path, candidate)
    return candidate
  }
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!
    if (!record) continue
    if (record.startsWith('? ')) {
      const candidate = get(record.slice(2))
      if (candidate) candidate.live = true
      continue
    }
    const kind = record[0]
    const count = kind === '1' ? 8 : kind === '2' ? 9 : kind === 'u' ? 10 : 0
    if (!count) throw new Error('Unsupported Git status record.')
    const fields = record.split(' ', count)
    const candidate = get(record.slice(fields.join(' ').length + 1))
    const original = kind === '2' ? get(records[++i]!) : null
    if (kind === '2' && original && fields[1]?.startsWith('R'))
      original.head = { mode: fields[3]!, oid: gitOidSchema.parse(fields[6]) }
    if (!candidate) continue
    const unmerged = kind === 'u'
    if (unmerged) candidate.unmerged = true
    else if (kind === '1' && fields[3] !== '000000')
      candidate.head = { mode: fields[3]!, oid: gitOidSchema.parse(fields[6]) }
    if (fields[4] !== '000000')
      candidate.index = { mode: fields[4]!, oid: gitOidSchema.parse(fields[unmerged ? 8 : 7]) }
    // D. may be followed (or preceded) by a separate untracked record for the same path.
    if (fields[unmerged ? 6 : 5] !== '000000') candidate.live = true
  }
  return candidates
}

async function readUncommittedStatus(
  root: VerifiedGitRoot,
  cfg: EffectiveUncommittedGitConfig,
  signal: AbortSignal,
) {
  const drivers = await readRepoDriverDisableArgs(root.topLevel, signal)
  const result = await workspaceGitBuffer(
    [
      ...drivers,
      '-c',
      `core.autocrlf=${cfg.autocrlf}`,
      '-c',
      `core.eol=${cfg.eol}`,
      '-c',
      `core.fileMode=${cfg.fileMode}`,
      '-c',
      `core.symlinks=${cfg.symlinks}`,
      '-c',
      'core.untrackedCache=false',
      '-c',
      'attr.tree=',
      'status',
      '--porcelain=v2',
      '-z',
      '--untracked-files=all',
      '--no-renames',
      '--ignore-submodules=dirty',
      '--',
      '.',
    ],
    root.scopeRoot,
    signal,
    { trustRoot: root.topLevel, maxOutputBytes: METADATA_OUTPUT_BYTES },
  )
  return result.stdout
}

// Bound UTF-16 command-line length as well as path count on Windows.
function* pathBatches(paths: string[]) {
  for (let start = 0; start < paths.length;) {
    const first = start
    let chars = 0
    while (start < paths.length && start - first < 128) {
      const cost = paths[start]!.length + 3
      if (chars + cost > 8192 && start > first) break
      chars += cost
      start++
    }
    yield paths.slice(first, start)
  }
}

async function discoverCandidates(
  ctx: ComparisonContext,
  headTree: string | null,
  protectedDb: ProtectedLiveDbScope,
) {
  const { root, cfg, signal } = ctx
  const candidates = statusCandidates(
    await readUncommittedStatus(root, cfg, signal),
    root.repoPrefix,
  )
  const tracked = [...candidates]
    .filter(([, entry]) => entry.index && !entry.unmerged)
    .map(([path]) => path)
  for (const batch of pathBatches(tracked)) {
    // oxlint-disable-next-line no-await-in-loop -- Bound path arguments for index flag queries.
    const { stdout } = await workspaceGitBuffer(
      ['--literal-pathspecs', 'ls-files', '-v', '-z', '--', ...batch],
      root.scopeRoot,
      signal,
      { trustRoot: root.topLevel, maxOutputBytes: METADATA_OUTPUT_BYTES },
    )
    for (const token of parseNullDelimitedStrings(stdout)) {
      const entry = candidates.get(token.slice(2))
      if (entry && ignoresWorktree(token[0])) entry.worktreeIgnored = true
    }
  }
  if (!headTree) return candidates
  // Unmerged h2 is the index's "ours", not necessarily the actual HEAD entry.
  const conflicts = [...candidates].filter(([, entry]) => entry.unmerged).map(([path]) => path)
  for (const batch of pathBatches(conflicts)) {
    // oxlint-disable-next-line no-await-in-loop -- Bound ls-tree argument batches.
    const tree = await workspaceGitBuffer(
      ['--literal-pathspecs', 'ls-tree', '-z', headTree, '--', ...batch],
      root.topLevel,
      signal,
      { maxOutputBytes: METADATA_OUTPUT_BYTES },
    )
    for (const [path, head] of parseLsTreeEntriesZ(tree.stdout)) {
      const candidate = candidates.get(path)
      if (candidate && head.type !== 'tree') candidate.head = head
    }
  }
  if (
    await hasTrackedProtectedDbInHead(root.topLevel, root.scopeRoot, headTree, protectedDb, signal)
  ) {
    const tree = await workspaceGitBuffer(
      ['ls-tree', '-r', '-z', headTree],
      root.topLevel,
      signal,
      { maxOutputBytes: METADATA_OUTPUT_BYTES },
    )
    for (const [path, head] of parseLsTreeEntriesZ(tree.stdout))
      if (isProtectedLiveDbPath(join(root.scopeRoot, path), protectedDb))
        candidates.set(path, { head, live: false })
  }
  return candidates
}

async function directoryGitlink(
  ctx: ComparisonContext,
  path: string,
  entry: Candidate,
  info: BigIntStats,
) {
  const { root, signal } = ctx
  const dir = join(root.scopeRoot, path)
  if ((await realpath(dir)) !== dir) throw drift()
  const marker = await statIfPresent(join(dir, '.git'))
  if (!marker) return entry.index?.mode === '160000' ? entry.index : undefined
  if (!marker.isFile() && !marker.isDirectory()) throw drift()
  const commit = await revParseQuiet(dir, 'HEAD^{commit}', signal, root.topLevel)
  const after = await statIfPresent(dir)
  if (!after || fileSignature(after) !== fileSignature(info) || (await realpath(dir)) !== dir)
    throw drift()
  return commit ? { mode: '160000', oid: gitOidSchema.parse(commit) } : undefined
}

// A request owns the temporary index and object directory through diff-tree. Keep at most
// one batch of pending bytes, and remember only OIDs after each flush.
function comparisonTreeWriter(input: LiveTreeContext, headTreeOid: string) {
  const { storageRoot, verifiedRoot: root, signal } = input
  const removals = new Set<string>()
  const changedEntries = new Map<string, Entry>()
  const seen = new Set<string>()
  const pending = new Map<string, Buffer>()
  let pendingBytes = 0
  let roundBytes = 0
  let directory: string | undefined
  let objectEnv: Record<string, string> | undefined

  async function prepare() {
    if (!directory) {
      const workDir = join(storageRoot, 'work')
      await mkdir(workDir, { recursive: true, mode: 0o700 })
      directory = await mkdtemp(join(workDir, 'uncommitted-'))
      const objects = join(directory, 'objects')
      await mkdir(objects, { mode: 0o700 })
      objectEnv = {
        GIT_OBJECT_DIRECTORY: objects,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: root.gitObjectsDir,
      }
    }
    return directory
  }

  async function flush() {
    if (!pending.size) return
    const present = await verifyLiveBlobOids(root.topLevel, [...pending.keys()], {}, signal)
    const missing = [...pending.keys()].filter((oid) => !present.has(oid))
    if (missing.length) {
      await prepare()
      await runBoundedPool(missing, HASH_CONCURRENCY, signal, async (oid) => {
        const result = await workspaceGitBuffer(
          ['hash-object', '-w', '--no-filters', '--stdin'],
          root.topLevel,
          signal,
          { env: objectEnv!, stdin: pending.get(oid)!, maxOutputBytes: 4096 },
        )
        if (result.stdout.toString('utf8').trim() !== oid)
          throw new Error('Unexpected comparison blob identity.')
      })
    }
    pending.clear()
    pendingBytes = 0
  }

  async function put(path: string, entry: Entry, bytes?: Buffer, rawBytes = 0) {
    roundBytes += Math.max(rawBytes, bytes?.length ?? 0)
    if (roundBytes > WORKSPACE_ROUND_BYTES)
      throw new GitRoundBudgetError('This round exceeds the 1 GiB Pact workspace snapshot budget.')
    changedEntries.set(path, entry)
    if (!bytes || seen.has(entry.oid)) return
    seen.add(entry.oid)
    pending.set(entry.oid, bytes)
    pendingBytes += bytes.buffer.byteLength
    if (pendingBytes >= 16 * 1024 * 1024 || pending.size >= 2048) await flush()
  }

  async function finish() {
    if (!changedEntries.size && !removals.size) return { treeOid: headTreeOid, objectEnv }
    await flush()
    const index = join(await prepare(), 'index')
    const env = { ...objectEnv, GIT_INDEX_FILE: index }
    const run = (args: string[], stdin?: string) =>
      workspaceGitBuffer(
        ['-c', 'core.splitIndex=false', '-c', 'core.sparseCheckout=false', ...args],
        root.topLevel,
        signal,
        { env, ...(stdin !== undefined ? { stdin } : {}), maxOutputBytes: 4096 },
      )
    await run(['read-tree', headTreeOid])
    if (removals.size)
      await run(
        ['update-index', '--force-remove', '-z', '--stdin'],
        [...removals].join('\0') + '\0',
      )
    if (changedEntries.size) {
      const records = Array.from(
        changedEntries,
        ([path, entry]) => `${entry.mode} ${entry.oid}\t${path}\0`,
      )
      await run(['update-index', '-z', '--index-info'], records.join(''))
    }
    const result = await run(['write-tree'])
    return { treeOid: gitOidSchema.parse(result.stdout.toString('utf8').trim()), objectEnv }
  }

  async function cleanup() {
    if (directory)
      await rm(directory, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined)
  }
  function reserveStream(size: bigint) {
    if (size > BigInt(WORKSPACE_ROUND_BYTES - roundBytes)) return false
    roundBytes += Number(size)
    return true
  }
  return { changedEntries, removals, put, finish, cleanup, reserveStream }
}

async function buildComparison(
  input: LiveTreeContext,
  ctx: ComparisonContext,
  candidates: Map<string, Candidate>,
  writer: ReturnType<typeof comparisonTreeWriter>,
) {
  const { root, signal } = ctx
  const { protectedDb } = input
  const rawOverrides = new Map<string, RawOverride>()
  const headPointers = new Set<string>()
  const worktreeIgnoredPaths = new Set<string>()
  const absentWorktreeIgnoredPaths = new Set<string>()
  const skippedPathStats: Record<string, string> = Object.create(null)
  const skip = (path: string, info: BigIntStats) => {
    skippedPathStats[path] = fileSignature(info)
  }
  const paths = [...candidates.keys()].toSorted(compareUtf8Path)
  const fingerprint = createHash('sha256').update(JSON.stringify(ctx.cfg))
  // Oversized candidates may prove equality, but never enter the comparison object store.
  async function streamMatchesHead(
    path: string,
    entry: Candidate,
    attrs: Attributes,
    info: BigIntStats,
  ) {
    const { head, headPointer } = entry
    if (
      !head ||
      info.nlink !== 1n ||
      info.size > BigInt(WORKSPACE_ROUND_BYTES) ||
      (head.mode !== '100644' && head.mode !== '100755') ||
      effectiveMode(ctx.cfg, info, entry) !== head.mode
    )
      return false
    let expected: string
    let hash
    if (
      attrs.filter === 'lfs' &&
      headPointer &&
      !headPointer.extended &&
      BigInt(headPointer.size) === info.size
    ) {
      expected = headPointer.sha256
      hash = createHash('sha256')
    } else {
      if (
        attributeEnabled(attrs.filter) ||
        attributeEnabled(attrs['working-tree-encoding']) ||
        cleanEolPolicy(attrs, ctx.cfg) !== 'none' ||
        attrs.ident === 'set'
      )
        return false
      const size = (await batchCheckObjectSizes(root.topLevel, [head.oid], signal)).get(head.oid)
      if (size === undefined || BigInt(size) !== info.size) return false
      expected = head.oid
      hash = createHash(ctx.oidLength === 64 ? 'sha256' : 'sha1').update(`blob ${info.size}\0`)
    }
    if (!writer.reserveStream(info.size)) return false
    const read = await readBoundedLiveRegularFile(
      root.scopeRoot,
      path,
      join(root.scopeRoot, path),
      info,
      protectedDb,
      Number(info.size),
      signal,
      (chunk) => hash.update(chunk),
      true,
    )
    if (read.kind !== 'ok') throw drift()
    return hash.digest('hex') === expected
  }
  async function visit(path: string, attrs: Attributes) {
    const entry = candidates.get(path)!
    const abs = join(root.scopeRoot, path)
    const remove = () => {
      if (entry.head) writer.removals.add(path)
    }
    // With skip-worktree/assume-unchanged the comparison uses the index. Disk bytes
    // supply only the live preview and write guard, and may legitimately be absent.
    if (entry.worktreeIgnored) {
      worktreeIgnoredPaths.add(path)
      if (!entry.index) return remove()
      if (entry.head?.mode === entry.index.mode && entry.head.oid === entry.index.oid) return
    } else if (!entry.live) return remove()
    const unsafe =
      isProtectedLiveDbPath(abs, protectedDb) ||
      (await hasSymlinkAncestor(root.scopeRoot, path, new Map()))
    const info = unsafe ? null : await statIfPresent(abs)
    if (
      entry.worktreeIgnored &&
      entry.index &&
      (!info?.isFile() ||
        info.size > BigInt(WORKSPACE_FILE_BYTES) ||
        isProtectedLiveDbPath(abs, protectedDb, info))
    ) {
      absentWorktreeIgnoredPaths.add(path)
      await writer.put(path, entry.index)
      return
    }
    if (unsafe || (info && isProtectedLiveDbPath(abs, protectedDb, info))) return remove()
    if (!info) throw drift()
    if (info.isDirectory()) {
      const link = await directoryGitlink(ctx, path, entry, info)
      if (!link) remove()
      else if (entry.head?.mode !== link.mode || entry.head.oid !== link.oid)
        await writer.put(path, link)
      return
    }
    if (info.isSymbolicLink()) {
      const bytes = await readlink(abs, { encoding: 'buffer' })
      const current = await statIfPresent(abs)
      if (
        !current ||
        fileSignature(current) !== fileSignature(info) ||
        (await hasSymlinkAncestor(root.scopeRoot, path, new Map()))
      )
        throw drift()
      const oid = computeGitBlobOid(bytes, ctx.oidLength)
      if (entry.head?.mode !== '120000' || entry.head.oid !== oid)
        await writer.put(path, { mode: '120000', oid }, bytes)
      return
    }
    if (!info.isFile()) {
      remove()
      return
    }
    if (info.size > BigInt(WORKSPACE_FILE_BYTES)) {
      if (!(await streamMatchesHead(path, entry, attrs, info))) skip(path, info)
      return
    }
    let compared
    try {
      compared = await compareRegular(
        ctx,
        path,
        entry,
        attrs,
        info,
        protectedDb,
        false,
        input.verifyRawEntries,
      )
    } catch (error) {
      if (error instanceof GitRoundBudgetError) return skip(path, info)
      throw error
    }
    if (compared.unchanged) return
    const { metadata, oid, mode, bytes } = compared
    rawOverrides.set(path, metadata)
    fingerprint.update(JSON.stringify([path, metadata.rawBytes, metadata.rawSha256, mode]))
    await writer.put(
      path,
      { mode, oid },
      entry.worktreeIgnored || entry.head?.oid === oid ? undefined : bytes,
      metadata.rawBytes,
    )
  }
  for (let offset = 0; offset < paths.length; offset += 1024) {
    const batch = paths.slice(offset, offset + 1024)
    // oxlint-disable-next-line no-await-in-loop -- Discard attributes after each batch.
    const attrs = await readUncommittedAttributes(root, batch, signal)
    const pointerCandidates: Candidate[] = []
    const indexOids = new Set<string>()
    for (const path of batch) {
      const entry = candidates.get(path)!
      const rules = attrs.get(path)!
      if (
        (entry.head?.mode === '100644' || entry.head?.mode === '100755') &&
        (!entry.live || rules.filter === 'lfs')
      )
        pointerCandidates.push(entry)
      const index = entry.index
      if (
        entry.live &&
        index &&
        index.mode !== '160000' &&
        !ctx.indexCrlf.has(index.oid) &&
        !entry.worktreeIgnored &&
        rules.filter !== 'lfs' &&
        cleanEolPolicy(rules, ctx.cfg) === 'auto'
      )
        indexOids.add(index.oid)
    }
    // oxlint-disable-next-line no-await-in-loop -- Bound prefetch to the current attribute batch.
    await prefetchIndexCrlf(ctx, indexOids)
    // oxlint-disable-next-line no-await-in-loop -- Only inspect pointer-sized blobs for this batch.
    await readBatchPointers(ctx, pointerCandidates)
    for (const path of batch) {
      signal.throwIfAborted()
      const entry = candidates.get(path)!
      if (entry.headPointer) headPointers.add(path)
      const rules = attrs.get(path)!
      fingerprint.update(JSON.stringify([path, rules]))
      // oxlint-disable-next-line no-await-in-loop -- One active file buffer plus the bounded writer batch.
      await visit(path, rules)
    }
  }
  const skippedPaths = Object.keys(skippedPathStats).toSorted(compareUtf8Path)
  return {
    changedEntries: writer.changedEntries as ReadonlyMap<string, Entry>,
    removedPaths: writer.removals as ReadonlySet<string>,
    rawOverrides,
    headPointers,
    worktreeIgnoredPaths,
    absentWorktreeIgnoredPaths,
    skippedPaths,
    skippedPathStats,
    incomplete: skippedPaths.length > WORKSPACE_CHANGE_FILES,
    conversionFingerprint: fingerprint.digest('hex'),
  }
}

async function unbornOidLength(root: VerifiedGitRoot, signal: AbortSignal) {
  const format = (
    await workspaceGitBuffer(['rev-parse', '--show-object-format'], root.topLevel, signal)
  ).stdout
    .toString('utf8')
    .trim()
  if (format !== 'sha1' && format !== 'sha256') throw new Error('Unsupported Git object format.')
  return format === 'sha1' ? 40 : 64
}

async function captureAttempt(input: LiveTreeContext, initialHead: string | null | undefined) {
  const { verifiedRoot: root, protectedDb, signal } = input
  const scope = await statIfPresent(root.scopeRoot)
  if (
    !scope?.isDirectory() ||
    scope.dev.toString() !== root.rootDevice ||
    scope.ino.toString() !== root.rootInode ||
    (await realpath(root.scopeRoot)) !== root.scopeRoot
  )
    throw drift()
  const index = await indexSignature(root)
  const headCommitOid =
    initialHead === undefined
      ? await revParseQuiet(root.topLevel, 'HEAD^{commit}', signal)
      : initialHead
  const headSubtreeOid = await resolveHeadSubtreeOid(
    root.topLevel,
    headCommitOid,
    root.repoPrefix,
    signal,
  )
  const oidLength = headCommitOid?.length ?? (await unbornOidLength(root, signal))
  const headTreeOid =
    headSubtreeOid ??
    createHash(oidLength === 64 ? 'sha256' : 'sha1')
      .update('tree 0\0')
      .digest('hex')
  const cfg = await readEffectiveUncommittedGitConfig(root.topLevel, signal)
  const ctx: ComparisonContext = { root, cfg, oidLength, signal, indexCrlf: new Map() }
  const writer = comparisonTreeWriter(input, headTreeOid)
  const changed = async () =>
    (await verifyScopeNotRedirected(root.scopeRoot, scope)) ||
    index !== (await indexSignature(root)) ||
    headCommitOid !== (await revParseQuiet(root.topLevel, 'HEAD^{commit}', signal))
  try {
    const candidates = await discoverCandidates(ctx, headSubtreeOid, protectedDb)
    const result = await conversionSlots.run(
      signal,
      async () => {
        const comparison = await buildComparison(input, ctx, candidates, writer)
        const tree = await writer.finish()
        return { ...comparison, ...tree }
      },
      'background',
    )
    if (await changed()) throw drift()
    return { ...result, headTreeOid, headCommitOid, cleanup: writer.cleanup }
  } catch (error) {
    await writer.cleanup()
    signal.throwIfAborted()
    // A concurrent replacement may interrupt Git before the normal consistency check.
    if (!(error instanceof WorkspaceChangeError) && (await changed())) throw drift()
    throw error
  }
}

/** Called under the checkout lock. Retry a drifted read once under the original deadline. */
export async function captureUncommittedTree(input: LiveTreeContext) {
  try {
    return { ...(await captureAttempt(input, input.initialHeadCommitOid)), retried: false }
  } catch (error) {
    input.signal.throwIfAborted()
    if (!(error instanceof WorkspaceChangeError && error.code === 'CONFLICT')) throw error
    return { ...(await captureAttempt(input, undefined)), retried: true }
  }
}
