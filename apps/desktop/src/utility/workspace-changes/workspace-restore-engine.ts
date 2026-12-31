/* oxlint-disable no-await-in-loop -- Preflight verification and filesystem apply run sequentially to preserve strict zero-write preflight and deterministic ordering. */

import { createHash, randomUUID } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import {
  link,
  lstat,
  mkdir,
  open,
  opendir,
  realpath,
  rename,
  rmdir,
  stat,
  unlink,
} from 'node:fs/promises'
import { basename, dirname, join, sep } from 'node:path'

import {
  CHECKPOINT_RESTORE_PREVIEW_BYTES,
  WORKSPACE_CHANGE_FILES,
  WORKSPACE_FILE_BYTES,
  WORKSPACE_OPERATION_TIMEOUT_MS,
  WORKSPACE_ROUND_BYTES,
  sessionCheckpointRestorePreviewSchema,
  type AppError,
  type SessionCheckpoint,
  type SessionCheckpointForkEligibility,
  type SessionCheckpointRestorePreview,
  type SessionCheckpointRestorePreviewFile,
  type SessionCheckpointTargetAnchor,
} from '@pact/contracts'
import {
  matchesPhysicalRoot,
  toPublicSessionCheckpoint,
  type PersistedWorkspaceFileChange,
  type SessionCheckpointRecord,
} from '@pact/persistence'

import {
  captureTreeSnapshot,
  computeGitBlobOid,
  diffTrees,
  GitObjectMissingError,
  isProtectedLiveDbPath,
  mergeThreeWay,
  readBlobBytes,
  readTreeEntriesForPaths,
  verifyCheckpointRef,
  revParseQuiet,
  type VerifiedGitRoot,
  type ProtectedLiveDbScope,
  type SnapshotMetadata,
} from './git-checkpoint-store'

export const CHECKPOINT_RESTORE_NOTICE =
  'Restoring this checkpoint updates workspace files and automatically notifies agents of the restored files on your next message.'

const READ_CHUNK_BYTES = 256 * 1024
const MAX_DIR_REPLACE_SCAN_ENTRIES = WORKSPACE_CHANGE_FILES * 4

export class WorkspaceChangeError extends Error {
  constructor(
    readonly code: AppError['code'],
    message: string,
  ) {
    super(message)
    this.name = 'WorkspaceChangeError'
  }
}

interface LiveRegularFile {
  exists: true
  bytes: Buffer
  sha256: string
  gitBlobSha1: string
  gitBlobSha256: string
  mode: number
  dev: string
  ino: string
  size: number
  mtimeNs: string
}

interface LiveFingerprint {
  exists: boolean
  dev?: string
  ino?: string
  size?: number
  mtimeNs?: string
  sha256?: string
  gitBlobSha1?: string
  gitBlobSha256?: string
  mode?: number
}

interface DiskAction {
  kind: 'write' | 'delete'
  path: string
  source?: { kind: 'blob'; oid: string; expectedBytes: number } | { kind: 'bytes'; bytes: Buffer }
  mode?: number
  expectedLive: LiveFingerprint
}

export interface RestoreContext {
  root: string
  /** Git worktree top-level directory used for object/tree/ref commands (equals `root` at repo root). */
  gitRoot: string
  rootDevice: string | null
  rootInode: string | null
  protectedDb: ProtectedLiveDbScope
  /** Registered Project directories (and their ancestors up to `root`) that empty-dir cleanup must never remove or replace. */
  protectedDirs?: ReadonlySet<string> | undefined
  plannedDeletes: ReadonlySet<string>
  plannedEmptyDirs?: Set<string> | undefined
  signal?: AbortSignal | undefined
  deadlineAt?: number | undefined
  dirScanBudget?: { remaining: number } | undefined
}

function fail(code: AppError['code'], message: string): never {
  throw new WorkspaceChangeError(code, message)
}

function collectPlannedDeletes(
  files: ReadonlyArray<{ path: string; previousPath: string | null; kind: string }>,
): Set<string> {
  const deletes = new Set<string>()
  for (const entry of files) {
    validateSafeRelativePath(entry.path)
    if (entry.previousPath !== null) {
      validateSafeRelativePath(entry.previousPath)
      deletes.add(entry.previousPath)
    }
    if (entry.kind === 'deleted') deletes.add(entry.path)
  }
  return deletes
}

export function validateSafeRelativePath(rawPath: string): string {
  if (!rawPath || rawPath.length > 4096) fail('VALIDATION', 'Invalid workspace file path.')
  if (rawPath.includes('\0') || rawPath.includes('\\')) {
    fail('VALIDATION', 'Workspace file path contains unsupported characters.')
  }
  if (rawPath.startsWith('/') || rawPath.endsWith('/')) {
    fail('VALIDATION', 'Workspace file path must be relative to the Project root.')
  }
  for (const segment of rawPath.split('/')) {
    if (!segment || segment === '.' || segment === '..') {
      fail('PERMISSION_DENIED', 'Path traversal outside the Project root is blocked.')
    }
    if (segment.toLowerCase() === '.git') {
      fail('PERMISSION_DENIED', 'Modifying Git internal metadata is blocked.')
    }
  }
  return rawPath
}

function assertNotProtectedLiveDb(
  root: string,
  relPath: string,
  protectedDb: ProtectedLiveDbScope,
  stats?: Pick<BigIntStats, 'dev' | 'ino'>,
): void {
  if (isProtectedLiveDbPath(join(root, relPath), protectedDb, stats)) {
    fail('PERMISSION_DENIED', `Refusing to modify Pact's active persistence file at ${relPath}.`)
  }
}

export async function verifyRootIdentity(
  root: string,
  device: string | null,
  inode: string | null,
): Promise<void> {
  if (!device || !inode) return
  const current = await stat(root, { bigint: true })
  if (
    !current.isDirectory() ||
    current.dev.toString() !== device ||
    current.ino.toString() !== inode
  ) {
    fail(
      'CONFLICT',
      'The Project directory identity changed on disk. Reopen the Project before modifying files.',
    )
  }
}

function hasPlannedDeleteInside(dirRel: string, plannedDeletes: ReadonlySet<string>): boolean {
  const prefix = `${dirRel}/`
  for (const candidate of plannedDeletes) {
    if (candidate.startsWith(prefix)) return true
  }
  return false
}

async function assertDirectoryFullyCoveredByDeletes(
  ctx: RestoreContext,
  dirRel: string,
  depth = 0,
): Promise<void> {
  ctx.signal?.throwIfAborted()
  if (ctx.deadlineAt !== undefined && performance.now() >= ctx.deadlineAt) {
    fail('CONFLICT', `Directory inspection for ${dirRel} exceeded its workspace deadline.`)
  }
  if (depth > 32)
    fail('CONFLICT', `Directory ${dirRel} is too deeply nested for automatic type replacement.`)
  const dirAbs = join(ctx.root, dirRel)
  if (!isWithinRoot(ctx.root, await realpath(dirAbs))) {
    fail('PERMISSION_DENIED', `Directory ${dirRel} escapes the Project root.`)
  }
  const budget = ctx.dirScanBudget ?? { remaining: MAX_DIR_REPLACE_SCAN_ENTRIES }
  ctx.dirScanBudget = budget
  const dir = await opendir(dirAbs, { bufferSize: 32 })
  try {
    for (;;) {
      ctx.signal?.throwIfAborted()
      if (ctx.deadlineAt !== undefined && performance.now() >= ctx.deadlineAt) {
        fail('CONFLICT', `Directory inspection for ${dirRel} exceeded its workspace deadline.`)
      }
      const entry = await dir.read()
      if (entry === null) break
      if ((budget.remaining -= 1) < 0) {
        fail(
          'CONFLICT',
          `Directory ${dirRel} exceeds the entry scan budget for automatic type replacement.`,
        )
      }
      const name = entry.name
      const childRel = `${dirRel}/${name}`
      const info = await lstat(join(dirAbs, name))
      if (info.isSymbolicLink()) {
        fail(
          'PERMISSION_DENIED',
          `Directory ${dirRel} contains a symbolic link (${childRel}) and cannot be replaced automatically.`,
        )
      }
      if (info.isDirectory()) {
        await assertDirectoryFullyCoveredByDeletes(ctx, childRel, depth + 1)
      } else if (!info.isFile() || !ctx.plannedDeletes.has(childRel)) {
        fail(
          'CONFLICT',
          `Directory ${dirRel} contains untracked or ignored content (${childRel}) that cannot be deleted automatically.`,
        )
      }
    }
  } finally {
    await dir.close().catch(() => undefined)
  }
  ctx.plannedEmptyDirs?.add(dirRel)
}

async function inspectPathInsideRoot(
  ctx: RestoreContext,
  relPath: string,
): Promise<{ leafPath: string; blockedByPlannedFileDelete: boolean; replacedDirectory: boolean }> {
  const safePath = validateSafeRelativePath(relPath)
  assertNotProtectedLiveDb(ctx.root, safePath, ctx.protectedDb)
  const segments = safePath.split('/')
  let current = ctx.root
  let currentRel = ''
  for (let index = 0; index < segments.length - 1; index += 1) {
    const seg = segments[index]!
    current = join(current, seg)
    currentRel = currentRel ? `${currentRel}/${seg}` : seg
    try {
      const info = await lstat(current)
      if (info.isSymbolicLink())
        fail('PERMISSION_DENIED', `Refusing to traverse symbolic link parent for ${safePath}.`)
      if (!info.isDirectory()) {
        if (info.isFile() && ctx.plannedDeletes.has(currentRel)) {
          return {
            leafPath: join(ctx.root, safePath),
            blockedByPlannedFileDelete: true,
            replacedDirectory: false,
          }
        }
        fail('PERMISSION_DENIED', `Refusing to traverse non-directory parent for ${safePath}.`)
      }
      if (!isWithinRoot(ctx.root, await realpath(current))) {
        fail('PERMISSION_DENIED', `Parent path for ${safePath} escapes the Project root.`)
      }
    } catch (error) {
      if (isEnoent(error)) break
      throw error
    }
  }
  const leafPath = join(ctx.root, safePath)
  let replacedDirectory = false
  try {
    const leafInfo = await lstat(leafPath, { bigint: true })
    assertNotProtectedLiveDb(ctx.root, safePath, ctx.protectedDb, leafInfo)
    if (leafInfo.isSymbolicLink())
      fail('PERMISSION_DENIED', `Refusing to overwrite symbolic link at ${safePath}.`)
    if (leafInfo.isDirectory()) {
      if (hasPlannedDeleteInside(safePath, ctx.plannedDeletes)) {
        await assertDirectoryFullyCoveredByDeletes(ctx, safePath)
        replacedDirectory = true
      } else {
        fail('PERMISSION_DENIED', `Refusing to overwrite directory at ${safePath}.`)
      }
    } else if (!leafInfo.isFile()) {
      fail('PERMISSION_DENIED', `Refusing to touch special non-regular file at ${safePath}.`)
    }
  } catch (error) {
    if (!isEnoent(error)) throw error
  }
  return { leafPath, blockedByPlannedFileDelete: false, replacedDirectory }
}

export async function readLiveRegularFile(
  ctx: RestoreContext,
  relPath: string,
  signal: AbortSignal,
): Promise<{ exists: false } | LiveRegularFile> {
  const inspected = await inspectPathInsideRoot(ctx, relPath)
  if (inspected.blockedByPlannedFileDelete || inspected.replacedDirectory) return { exists: false }
  let named: BigIntStats
  try {
    named = await lstat(inspected.leafPath, { bigint: true })
  } catch (error) {
    if (isEnoent(error)) return { exists: false }
    throw error
  }
  assertNotProtectedLiveDb(ctx.root, relPath, ctx.protectedDb, named)
  if (named.isSymbolicLink() || !named.isFile()) {
    fail('PERMISSION_DENIED', `Refusing to read non-regular file at ${relPath}.`)
  }
  if (named.size > BigInt(WORKSPACE_FILE_BYTES)) {
    fail(
      'CONFLICT',
      `Live file ${relPath} exceeds the 64 MiB limit and cannot be processed safely.`,
    )
  }
  const handle = await open(
    inspected.leafPath,
    constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0),
  )
  try {
    const before = await handle.stat({ bigint: true })
    assertNotProtectedLiveDb(ctx.root, relPath, ctx.protectedDb, before)
    if (!before.isFile() || before.dev !== named.dev || before.ino !== named.ino) {
      fail('CONFLICT', `File ${relPath} changed while being inspected.`)
    }
    if (before.size > BigInt(WORKSPACE_FILE_BYTES)) {
      fail(
        'CONFLICT',
        `Live file ${relPath} exceeds the 64 MiB limit and cannot be processed safely.`,
      )
    }
    const expectedSize = Number(before.size)
    const buffer = Buffer.allocUnsafe(expectedSize)
    const hash = createHash('sha256')
    let offset = 0
    while (offset < expectedSize) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        Math.min(READ_CHUNK_BYTES, expectedSize - offset),
        offset,
      )
      if (bytesRead === 0) fail('CONFLICT', `File ${relPath} changed while being read.`)
      hash.update(buffer.subarray(offset, offset + bytesRead))
      offset += bytesRead
    }
    const after = await handle.stat({ bigint: true })
    if (
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.size !== before.size ||
      after.mtimeNs !== before.mtimeNs
    ) {
      fail('CONFLICT', `File ${relPath} changed while being read.`)
    }
    return {
      exists: true,
      bytes: buffer,
      sha256: hash.digest('hex'),
      gitBlobSha1: computeGitBlobOid(buffer, 40),
      gitBlobSha256: computeGitBlobOid(buffer, 64),
      mode: Number(after.mode & 0o7777n),
      dev: after.dev.toString(),
      ino: after.ino.toString(),
      size: expectedSize,
      mtimeNs: after.mtimeNs.toString(),
    }
  } finally {
    await handle.close().catch(() => undefined)
  }
}

async function verifyExpectedLive(
  ctx: RestoreContext,
  action: Pick<DiskAction, 'path' | 'expectedLive'>,
  mode:
    | { fullHash: true; signal: AbortSignal }
    | { fullHash: false; deletedPaths: ReadonlySet<string> },
): Promise<void> {
  const expected = action.expectedLive
  if (mode.fullHash) {
    const current = await readLiveRegularFile(ctx, action.path, mode.signal)
    if (!expected.exists) {
      if (current.exists) {
        fail(
          'CONFLICT',
          `File ${action.path} appeared on disk while preparing this operation. Refresh and try again.`,
        )
      }
      return
    }
    if (
      !current.exists ||
      current.dev !== expected.dev ||
      current.ino !== expected.ino ||
      current.size !== expected.size ||
      current.sha256 !== expected.sha256 ||
      (expected.mode !== undefined && current.mode !== expected.mode)
    ) {
      fail(
        'CONFLICT',
        `File ${action.path} was modified externally while preparing this operation. No files were changed.`,
      )
    }
    // Keep mtimeNs synchronized with the verified full-hash snapshot so apply-phase fast checks stay consistent.
    expected.mtimeNs = current.mtimeNs
    return
  }
  if (mode.deletedPaths.has(action.path)) return
  let info: BigIntStats | null = null
  try {
    info = await lstat(join(ctx.root, action.path), { bigint: true })
  } catch (error) {
    if (!isEnoent(error)) throw error
  }
  if (!expected.exists) {
    if (info !== null) fail('CONFLICT', `File ${action.path} appeared externally during apply.`)
    return
  }
  if (
    info === null ||
    info.isSymbolicLink() ||
    !info.isFile() ||
    info.dev.toString() !== expected.dev ||
    info.ino.toString() !== expected.ino ||
    Number(info.size) !== expected.size ||
    info.mtimeNs.toString() !== expected.mtimeNs ||
    (expected.mode !== undefined && Number(info.mode & 0o7777n) !== expected.mode)
  ) {
    fail('CONFLICT', `File ${action.path} changed externally during apply.`)
  }
  assertNotProtectedLiveDb(ctx.root, action.path, ctx.protectedDb, info)
}

async function syncDirectory(dirPath: string): Promise<void> {
  if (process.platform === 'win32') return
  const handle = await open(dirPath, constants.O_RDONLY)
  try {
    await handle.sync()
  } finally {
    await handle.close().catch(() => undefined)
  }
}

function isUncertainIoError(error: unknown): boolean {
  const code =
    error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : ''
  return code === 'EIO' || code === 'ESTALE' || code === 'ETIMEDOUT'
}

async function createMissingParentDirs(
  ctx: RestoreContext,
  parentDir: string,
  mutatedDirs: Set<string>,
  onDiskMutated: () => void,
): Promise<void> {
  const toCreate: string[] = []
  let probe = parentDir
  while (probe !== ctx.root && isWithinRoot(ctx.root, probe)) {
    try {
      const info = await lstat(probe)
      if (info.isSymbolicLink() || !info.isDirectory()) {
        fail('CONFLICT', `Parent path ${probe} is not a regular directory.`)
      }
      break
    } catch (error) {
      if (!isEnoent(error)) throw error
      toCreate.push(probe)
      probe = dirname(probe)
    }
  }
  toCreate.reverse()
  for (const dirPath of toCreate) {
    try {
      await mkdir(dirPath)
      onDiskMutated()
      mutatedDirs.add(dirname(dirPath))
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'EEXIST' &&
        (await lstat(dirPath).catch(() => null))?.isDirectory()
      ) {
        continue
      }
      if (isUncertainIoError(error)) onDiskMutated()
      throw error
    }
  }
}

async function writeFileAtomicInParent(
  ctx: RestoreContext,
  relPath: string,
  bytes: Buffer,
  mode: number,
  expectedExists: boolean,
  beforePublish: () => Promise<void>,
  beforeTemp: (() => Promise<void>) | undefined,
  mutatedDirs: Set<string>,
  onDiskMutated: () => void,
): Promise<void> {
  const checkCtx: RestoreContext = {
    ...ctx,
    plannedDeletes: new Set(),
    plannedEmptyDirs: undefined,
  }
  await verifyRootIdentity(ctx.root, ctx.rootDevice, ctx.rootInode)
  const leafPath = (await inspectPathInsideRoot(checkCtx, relPath)).leafPath
  const parentDir = dirname(leafPath)
  let parentExisted = true
  try {
    await lstat(parentDir)
  } catch (error) {
    if (isEnoent(error)) parentExisted = false
    else throw error
  }
  if (!parentExisted) {
    await verifyRootIdentity(ctx.root, ctx.rootDevice, ctx.rootInode)
    await beforePublish()
    await createMissingParentDirs(ctx, parentDir, mutatedDirs, onDiskMutated)
    // Re-check ancestor chain AFTER mkdir to close concurrent missing-parent symlink swap.
    await inspectPathInsideRoot(checkCtx, relPath)
  }
  const resolvedParent = await realpath(parentDir)
  if (!isWithinRoot(ctx.root, resolvedParent)) {
    fail('PERMISSION_DENIED', `Target directory for ${relPath} escapes the Project root.`)
  }
  const parentStatBefore = await lstat(resolvedParent, { bigint: true })
  const verifyParentStable = async (): Promise<void> => {
    await verifyRootIdentity(ctx.root, ctx.rootDevice, ctx.rootInode)
    const nowStat = await lstat(resolvedParent, { bigint: true })
    if (
      nowStat.isSymbolicLink() ||
      !nowStat.isDirectory() ||
      nowStat.dev !== parentStatBefore.dev ||
      nowStat.ino !== parentStatBefore.ino
    ) {
      fail('CONFLICT', `Parent directory for ${relPath} changed externally during apply.`)
    }
  }
  const finalMode = mode > 0 ? mode & 0o777 : 0o644
  const tempPath = join(resolvedParent, `.pact-restore-${randomUUID()}.tmp`)
  let handle: Awaited<ReturnType<typeof open>> | undefined
  let tempOwned = true
  await beforeTemp?.()
  try {
    handle = await open(
      tempPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
      0o600,
    )
    await handle.writeFile(bytes)
    if (process.platform !== 'win32') await handle.chmod(finalMode)
    await handle.sync()
    await handle.close()
    handle = undefined
    await verifyParentStable()
    await beforePublish()
    const targetPath = join(resolvedParent, basename(leafPath))
    if (!expectedExists) {
      try {
        // Atomic no-clobber installation when the target is expected to be absent; never fall back to overwriting rename().
        await link(tempPath, targetPath)
      } catch (linkError) {
        if (
          linkError &&
          typeof linkError === 'object' &&
          'code' in linkError &&
          linkError.code === 'EEXIST'
        ) {
          fail('CONFLICT', `File ${relPath} appeared externally during apply.`)
        }
        if (isUncertainIoError(linkError)) onDiskMutated()
        throw linkError
      }
      onDiskMutated()
      mutatedDirs.add(resolvedParent)
      try {
        await unlink(tempPath)
        tempOwned = false
      } catch (cleanupError) {
        if (!isEnoent(cleanupError)) throw cleanupError
        tempOwned = false
      }
    } else {
      try {
        await rename(tempPath, targetPath)
        tempOwned = false
      } catch (renameError) {
        if (isUncertainIoError(renameError)) onDiskMutated()
        throw renameError
      }
      onDiskMutated()
      mutatedDirs.add(resolvedParent)
    }
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined)
    if (tempOwned) await unlink(tempPath).catch(() => undefined)
    throw error
  }
}

async function deleteFileAndPruneEmptyParents(
  ctx: RestoreContext,
  relPath: string,
  beforeUnlink: () => Promise<void>,
  mutatedDirs: Set<string>,
  onDiskMutated: () => void,
): Promise<void> {
  await verifyRootIdentity(ctx.root, ctx.rootDevice, ctx.rootInode)
  const leafPath = (
    await inspectPathInsideRoot(
      { ...ctx, plannedDeletes: new Set(), plannedEmptyDirs: undefined },
      relPath,
    )
  ).leafPath
  await beforeUnlink()
  try {
    await unlink(leafPath)
    onDiskMutated()
    mutatedDirs.add(dirname(leafPath))
  } catch (error) {
    if (isUncertainIoError(error)) onDiskMutated()
    if (!isEnoent(error)) throw error
  }
  let current = dirname(leafPath)
  while (current !== ctx.root && isWithinRoot(ctx.root, current)) {
    if (ctx.protectedDirs?.has(current)) break
    try {
      await verifyRootIdentity(ctx.root, ctx.rootDevice, ctx.rootInode)
      const info = await lstat(current)
      if (info.isSymbolicLink() || !info.isDirectory()) break
      await rmdir(current)
      onDiskMutated()
      mutatedDirs.delete(current)
      mutatedDirs.add(dirname(current))
      current = dirname(current)
    } catch {
      break
    }
  }
}

async function removePlannedEmptyDirs(
  ctx: RestoreContext,
  plannedEmptyDirs: ReadonlySet<string>,
  mutatedDirs: Set<string>,
  onDiskMutated: () => void,
  signal: AbortSignal,
): Promise<void> {
  const ordered = [...plannedEmptyDirs].toSorted(
    (a, b) => b.split('/').length - a.split('/').length,
  )
  for (const dirRel of ordered) {
    signal.throwIfAborted()
    await verifyRootIdentity(ctx.root, ctx.rootDevice, ctx.rootInode)
    const dirAbs = join(ctx.root, dirRel)
    if (ctx.protectedDirs?.has(dirAbs)) {
      fail(
        'CONFLICT',
        `Restore cannot replace registered Project directory “${dirRel}” with a file or symbolic link.`,
      )
    }
    try {
      const info = await lstat(dirAbs)
      if (info.isSymbolicLink() || !info.isDirectory()) continue
      if (!isWithinRoot(ctx.root, await realpath(dirAbs))) {
        fail('PERMISSION_DENIED', `Directory ${dirRel} escapes root.`)
      }
      await rmdir(dirAbs)
      onDiskMutated()
      mutatedDirs.delete(dirAbs)
      mutatedDirs.add(dirname(dirAbs))
    } catch (error) {
      if (isUncertainIoError(error)) onDiskMutated()
      if (!isEnoent(error)) throw error
    }
  }
}

export function computeUndoMode(
  liveMode: number,
  beforeGitMode: number,
  execChanged: boolean,
): number {
  if (!execChanged) return liveMode
  if ((beforeGitMode & 0o111) !== 0) {
    const inferredExec = (liveMode & 0o444) >> 2
    return inferredExec > 0 ? liveMode | inferredExec : liveMode | 0o111
  }
  return liveMode & ~0o111
}

function fingerprintOf(live: { exists: false } | LiveRegularFile): LiveFingerprint {
  return live.exists
    ? {
        exists: true,
        dev: live.dev,
        ino: live.ino,
        size: live.size,
        mtimeNs: live.mtimeNs,
        sha256: live.sha256,
        gitBlobSha1: live.gitBlobSha1,
        gitBlobSha256: live.gitBlobSha256,
        mode: live.mode,
      }
    : { exists: false }
}

export function createActionPlanner(label: string) {
  const actions: DiskAction[] = []
  let totalBytes = 0
  return {
    actions,
    pushDelete(path: string, live: { exists: false } | LiveRegularFile): void {
      actions.push({ kind: 'delete', path, expectedLive: fingerprintOf(live) })
    },
    pushWrite(
      path: string,
      source: DiskAction['source'] & {},
      mode: number,
      live: { exists: false } | LiveRegularFile,
    ): void {
      totalBytes += source.kind === 'bytes' ? source.bytes.length : source.expectedBytes
      if (totalBytes > WORKSPACE_ROUND_BYTES) {
        fail('WORKSPACE_UNDO_UNAVAILABLE', `${label} exceeds the 1 GiB workspace round budget.`)
      }
      actions.push({ kind: 'write', path, source, mode, expectedLive: fingerprintOf(live) })
    },
  }
}

/** Shared Phase 2 + Phase 3 engine for Round Undo, Checkpoint Restore, and Hunk Reject. */
export async function commitAndApplyDiskPlan(input: {
  label: string
  ctx: RestoreContext
  actions: DiskAction[]
  extraVerifyChecks?: ReadonlyArray<Pick<DiskAction, 'path' | 'expectedLive'>>
  signal: AbortSignal
  deadlineAt: number
  validatePlannedPaths?: ((plannedPaths: string[]) => void) | undefined
  verifyBeforePublish?: (() => Promise<void>) | undefined
  captureProtectiveCheckpoint: () => Promise<SessionCheckpointRecord | null>
  onBeforeFirstWrite: (
    plannedPaths: string[],
    protectiveCheckpointId: string | null,
  ) => Promise<string>
  onDiskMutated?: () => void
}): Promise<{
  appliedCount: number
  opId: string
  protectiveCheckpoint: SessionCheckpointRecord | null
}> {
  const { label, ctx, actions, extraVerifyChecks = [], signal, deadlineAt } = input

  // Validate restricted target paths BEFORE creating any protective checkpoint or pruning refs.
  input.validatePlannedPaths?.(actions.map((a) => a.path))

  const protectiveCheckpoint = await input.captureProtectiveCheckpoint()
  if (
    protectiveCheckpoint &&
    (protectiveCheckpoint.incomplete || protectiveCheckpoint.skippedPaths.length > 0)
  ) {
    fail(
      'CONFLICT',
      `${label} was blocked because the protective checkpoint could not back up files larger than 64 MiB.`,
    )
  }

  // Verify EVERY existing planned endpoint is faithfully recoverable from the protective tree
  // (closes equal-length external edits, chmod drift, and newly ignored files before first write).
  if (protectiveCheckpoint) {
    const protectiveEntries = await readTreeEntriesForPaths(
      ctx.gitRoot,
      protectiveCheckpoint.treeOid,
      actions.map((a) => a.path),
      signal,
    )
    for (const action of actions) {
      const entry = protectiveEntries.get(action.path)
      if (!action.expectedLive.exists) {
        if (entry !== undefined) {
          fail(
            'CONFLICT',
            `Protective snapshot state for ${action.path} diverged from preflight. Refresh and try again.`,
          )
        }
        continue
      }
      const expectedOid =
        entry?.oid.length === 64
          ? action.expectedLive.gitBlobSha256
          : action.expectedLive.gitBlobSha1
      const isRegularGitMode = entry?.mode === '100644' || entry?.mode === '100755'
      const execMatches =
        process.platform === 'win32' ||
        (entry?.mode === '100755') === (((action.expectedLive.mode ?? 0) & 0o111) !== 0)
      if (
        !entry ||
        !isRegularGitMode ||
        !expectedOid ||
        entry.oid !== expectedOid ||
        !execMatches
      ) {
        fail(
          'CONFLICT',
          `File ${action.path} could not be verified in the protective checkpoint (modified externally or now ignored). No files were changed.`,
        )
      }
    }
  }

  await verifyRootIdentity(ctx.root, ctx.rootDevice, ctx.rootInode)
  for (const check of extraVerifyChecks) {
    signal.throwIfAborted()
    await verifyExpectedLive(ctx, check, { fullHash: true, signal })
  }
  for (const action of actions) {
    signal.throwIfAborted()
    await verifyExpectedLive(ctx, action, { fullHash: true, signal })
  }
  signal.throwIfAborted()
  const remainingMs = deadlineAt - performance.now()
  if (remainingMs <= 0) fail('CONFLICT', `${label} exceeded its workspace deadline before writing.`)

  const opId = await input.onBeforeFirstWrite(
    actions.map((a) => a.path),
    protectiveCheckpoint?.id ?? null,
  )

  const applyController = new AbortController()
  const applyTimer = setTimeout(
    () => applyController.abort(new Error(`${label} disk apply timed out.`)),
    Math.max(1, Math.floor(deadlineAt - performance.now())),
  )
  let diskMutated = false
  let appliedCount = 0
  const mutatedDirs = new Set<string>()
  const markMutated = (): void => {
    if (!diskMutated) {
      diskMutated = true
      input.onDiskMutated?.()
    }
  }
  const checkApplyDeadline = (): void => {
    applyController.signal.throwIfAborted()
    if (performance.now() >= deadlineAt) {
      fail('CONFLICT', `${label} disk apply timed out.`)
    }
  }
  try {
    const writes = actions.filter((a) => a.kind === 'write')
    const writePaths = new Set(writes.map((w) => w.path))
    const deletes = actions.filter((a) => a.kind === 'delete' && !writePaths.has(a.path))
    const deletedInPhase3 = new Set<string>()

    for (const del of deletes) {
      checkApplyDeadline()
      await verifyExpectedLive(ctx, del, { fullHash: false, deletedPaths: deletedInPhase3 })
      await deleteFileAndPruneEmptyParents(
        ctx,
        del.path,
        async () => {
          await input.verifyBeforePublish?.()
          checkApplyDeadline()
          await verifyExpectedLive(ctx, del, { fullHash: false, deletedPaths: deletedInPhase3 })
        },
        mutatedDirs,
        markMutated,
      )
      deletedInPhase3.add(del.path)
      appliedCount += 1
    }
    if (ctx.plannedEmptyDirs?.size) {
      checkApplyDeadline()
      await input.verifyBeforePublish?.()
      await removePlannedEmptyDirs(
        ctx,
        ctx.plannedEmptyDirs,
        mutatedDirs,
        markMutated,
        applyController.signal,
      )
    }
    for (const item of writes) {
      checkApplyDeadline()
      await verifyExpectedLive(ctx, item, { fullHash: false, deletedPaths: deletedInPhase3 })
      const bytes =
        item.source!.kind === 'bytes'
          ? item.source!.bytes
          : await readBlobBytes(ctx.gitRoot, item.source!.oid, applyController.signal)
      if (item.source!.kind === 'blob' && bytes.length !== item.source!.expectedBytes) {
        fail(
          'CONFLICT',
          `Snapshot object size for ${item.path} did not match its recorded byte count.`,
        )
      }
      await writeFileAtomicInParent(
        ctx,
        item.path,
        bytes,
        item.mode ?? 0o644,
        item.expectedLive.exists || deletedInPhase3.has(item.path),
        async () => {
          await input.verifyBeforePublish?.()
          checkApplyDeadline()
          await verifyExpectedLive(ctx, item, { fullHash: false, deletedPaths: deletedInPhase3 })
        },
        input.verifyBeforePublish,
        mutatedDirs,
        markMutated,
      )
      appliedCount += 1
    }
    for (const dir of mutatedDirs) {
      await syncDirectory(dir)
    }
  } catch (error) {
    if (diskMutated) {
      fail(
        'WORKSPACE_RECOVERY_REQUIRED',
        protectiveCheckpoint
          ? `${label} stopped partway through writing workspace files. Use the protective Session Checkpoint to restore your prior files.`
          : `${label} stopped before the new checkout was fully populated.`,
      )
    }
    throw error
  } finally {
    clearTimeout(applyTimer)
  }

  return { appliedCount, opId, protectiveCheckpoint }
}

export async function executeRoundUndo(input: {
  canonicalRoot: string
  topLevel?: string
  rootDevice: string | null
  rootInode: string | null
  storageRoot: string
  protectedLiveDbScope: ProtectedLiveDbScope
  protectedDirs?: ReadonlySet<string> | undefined
  targets: PersistedWorkspaceFileChange[]
  signal: AbortSignal
  deadlineAt: number
  verifyBeforePublish?: (() => Promise<void>) | undefined
  captureProtectiveCheckpoint: () => Promise<SessionCheckpointRecord | null>
  onBeforeFirstWrite: (
    plannedPaths: string[],
    protectiveCheckpointId: string | null,
  ) => Promise<string>
  onDiskMutated?: () => void
}): Promise<{ appliedCount: number; appliedPaths: string[]; opId: string | null }> {
  if (input.targets.length === 0) fail('VALIDATION', 'No remaining files are eligible for Undo.')
  await verifyRootIdentity(input.canonicalRoot, input.rootDevice, input.rootInode)
  const gitRoot = input.topLevel ?? input.canonicalRoot

  const plannedDeletes = new Set<string>()
  const plannedEmptyDirs = new Set<string>()
  for (const file of input.targets) {
    validateSafeRelativePath(file.path)
    if (file.previousPath !== null) validateSafeRelativePath(file.previousPath)
    if (file.kind === 'added' || file.kind === 'renamed') plannedDeletes.add(file.path)
  }
  const ctx: RestoreContext = {
    root: input.canonicalRoot,
    gitRoot,
    rootDevice: input.rootDevice,
    rootInode: input.rootInode,
    protectedDb: input.protectedLiveDbScope,
    protectedDirs: input.protectedDirs,
    plannedDeletes,
    plannedEmptyDirs,
    signal: input.signal,
    deadlineAt: input.deadlineAt,
  }
  const plan = createActionPlanner('Undo')
  const noopChecks: Array<Pick<DiskAction, 'path' | 'expectedLive'>> = []

  for (const file of input.targets) {
    input.signal.throwIfAborted()
    if (file.reason !== null || file.undoStrategy === 'unavailable') {
      fail('CONFLICT', file.reason ?? `File ${file.path} cannot be undone safely.`)
    }
    assertNotProtectedLiveDb(ctx.root, file.path, ctx.protectedDb)
    if (file.previousPath !== null)
      assertNotProtectedLiveDb(ctx.root, file.previousPath, ctx.protectedDb)

    const live = await readLiveRegularFile(ctx, file.path, input.signal)
    const readBlob = async (oid: string | null): Promise<Buffer | null> => {
      if (oid === null) return null
      try {
        return await readBlobBytes(ctx.gitRoot, oid, input.signal)
      } catch (error) {
        if (error instanceof GitObjectMissingError)
          fail('WORKSPACE_UNDO_UNAVAILABLE', error.message)
        throw error
      }
    }
    const beforeBytes = await readBlob(file.beforeBlobOid)
    const afterBytes = await readBlob(file.afterBlobOid)

    if (file.kind === 'added') {
      if (!live.exists) {
        noopChecks.push({ path: file.path, expectedLive: fingerprintOf(live) })
        continue
      }
      if (afterBytes && live.bytes.equals(afterBytes)) {
        plan.pushDelete(file.path, live)
        continue
      }
      fail(
        'CONFLICT',
        `Cannot undo added file ${file.path} because it was modified after this round.`,
      )
    }

    if (file.kind === 'deleted') {
      if (!beforeBytes || file.beforeBlobOid === null) {
        fail('CONFLICT', `Original bytes for ${file.path} are unavailable.`)
      }
      if (!live.exists) {
        plan.pushWrite(
          file.path,
          { kind: 'blob', oid: file.beforeBlobOid, expectedBytes: beforeBytes.length },
          file.before.mode || 0o644,
          live,
        )
        continue
      }
      if (live.bytes.equals(beforeBytes)) {
        noopChecks.push({ path: file.path, expectedLive: fingerprintOf(live) })
        continue
      }
      fail(
        'CONFLICT',
        `Cannot restore deleted file ${file.path} because a different file now exists at that path.`,
      )
    }

    if (!beforeBytes || !afterBytes || file.beforeBlobOid === null) {
      fail('CONFLICT', `Snapshot bytes for ${file.path} are unavailable.`)
    }
    const execChanged = ((file.before.mode & 0o111) !== 0) !== ((file.after.mode & 0o111) !== 0)
    const resolveSource = (liveBytes: Buffer) =>
      resolveUndoSource(
        ctx.gitRoot,
        input.storageRoot,
        file.path,
        liveBytes,
        beforeBytes,
        afterBytes,
        file.beforeBlobOid!,
        input.signal,
      )

    if (file.kind === 'renamed' && file.previousPath !== null) {
      const prevLive = await readLiveRegularFile(ctx, file.previousPath, input.signal)
      if (!live.exists && prevLive.exists && prevLive.bytes.equals(beforeBytes)) {
        noopChecks.push(
          { path: file.path, expectedLive: fingerprintOf(live) },
          { path: file.previousPath, expectedLive: fingerprintOf(prevLive) },
        )
        continue
      }
      if (prevLive.exists) {
        fail(
          'CONFLICT',
          `Cannot undo rename to ${file.previousPath} because a file already exists there.`,
        )
      }
      if (!live.exists) {
        fail(
          'CONFLICT',
          `Cannot undo renamed file ${file.path} because it no longer exists on disk.`,
        )
      }
      const targetMode = computeUndoMode(live.mode, file.before.mode, execChanged)
      plan.pushWrite(file.previousPath, await resolveSource(live.bytes), targetMode, prevLive)
      plan.pushDelete(file.path, live)
      continue
    }

    if (!live.exists) {
      fail('CONFLICT', `Cannot undo ${file.path} because it was deleted after this round.`)
    }
    const targetMode = computeUndoMode(live.mode, file.before.mode, execChanged)
    const execAlreadyMatches =
      process.platform === 'win32' ||
      !execChanged ||
      ((live.mode & 0o111) !== 0) === ((file.before.mode & 0o111) !== 0)

    if (beforeBytes.equals(afterBytes)) {
      if (execAlreadyMatches) {
        noopChecks.push({ path: file.path, expectedLive: fingerprintOf(live) })
        continue
      }
      plan.pushWrite(file.path, { kind: 'bytes', bytes: live.bytes }, targetMode, live)
      continue
    }
    if (live.bytes.equals(beforeBytes) && execAlreadyMatches) {
      noopChecks.push({ path: file.path, expectedLive: fingerprintOf(live) })
      continue
    }
    plan.pushWrite(file.path, await resolveSource(live.bytes), targetMode, live)
  }

  if (plan.actions.length === 0) {
    await verifyRootIdentity(ctx.root, ctx.rootDevice, ctx.rootInode)
    for (const check of noopChecks) {
      input.signal.throwIfAborted()
      await verifyExpectedLive(ctx, check, { fullHash: true, signal: input.signal })
    }
    return { appliedCount: 0, appliedPaths: [] as string[], opId: null }
  }

  const applied = await commitAndApplyDiskPlan({
    label: 'Undo',
    ctx,
    actions: plan.actions,
    extraVerifyChecks: noopChecks,
    signal: input.signal,
    deadlineAt: input.deadlineAt,
    verifyBeforePublish: input.verifyBeforePublish,
    captureProtectiveCheckpoint: input.captureProtectiveCheckpoint,
    onBeforeFirstWrite: input.onBeforeFirstWrite,
    ...(input.onDiskMutated ? { onDiskMutated: input.onDiskMutated } : {}),
  })
  const appliedPaths =
    applied.appliedCount > 0 ? [...new Set(plan.actions.map((action) => action.path))] : []
  return { appliedCount: applied.appliedCount, appliedPaths, opId: applied.opId }
}

async function checkCheckpointPreconditions(
  canonicalRoot: string,
  rootDevice: string | null,
  rootInode: string | null,
  checkpoint: SessionCheckpointRecord,
  signal: AbortSignal,
): Promise<{ refValid: boolean; blockers: string[] }> {
  const blockers: string[] = []
  if (!matchesPhysicalRoot(checkpoint.rootDevice, checkpoint.rootInode, rootDevice, rootInode)) {
    blockers.push(
      'This checkpoint was captured in a different Project directory identity and cannot be restored here.',
    )
  }
  const refValid = await verifyCheckpointRef(
    canonicalRoot,
    checkpoint.refName,
    checkpoint.treeOid,
    signal,
    checkpoint.commitOid,
  )
  if (!refValid) {
    blockers.push(
      'This Git checkpoint reference is missing or no longer matches its recorded snapshot.',
    )
  }
  if (checkpoint.incomplete) {
    blockers.push(
      'This checkpoint was incomplete when captured (>256 oversized files skipped) and cannot be restored automatically.',
    )
  }
  return { refValid, blockers }
}

function truncateBlocker(text: string): string {
  return text.length <= 500 ? text : `${text.slice(0, 497)}...`
}

function assertLiveMatchesSnapshot(
  live: { exists: false } | LiveRegularFile,
  relPath: string,
  expectedBytes: number,
  expectedBlobOid: string | null,
): asserts live is LiveRegularFile {
  const actualOid =
    live.exists && expectedBlobOid !== null
      ? expectedBlobOid.length === 64
        ? live.gitBlobSha256
        : live.gitBlobSha1
      : null
  if (
    !live.exists ||
    live.size !== expectedBytes ||
    (expectedBlobOid !== null && actualOid !== expectedBlobOid)
  ) {
    fail('CONFLICT', `File ${relPath} changed externally after capturing the live snapshot.`)
  }
}

interface CheckpointRestoreBaseInput {
  canonicalRoot: string
  topLevel?: string | undefined
  repoPrefix?: string | undefined
  gitDir: string
  gitCommonDir?: string | undefined
  rootDevice: string | null
  rootInode: string | null
  storageRoot: string
  protectedLiveDbScope: ProtectedLiveDbScope
  checkpoint: SessionCheckpointRecord
  signal: AbortSignal
}

export async function previewCheckpointRestore(
  input: CheckpointRestoreBaseInput & {
    gitObjectsDir: string
    rootDevice: string
    rootInode: string
    projectBusy: boolean
    forkEligibility?: SessionCheckpointForkEligibility | undefined
    targetAnchor?: SessionCheckpointTargetAnchor | null | undefined
  },
): Promise<SessionCheckpointRestorePreview> {
  const gitRoot = input.topLevel ?? input.canonicalRoot
  const { refValid, blockers } = await checkCheckpointPreconditions(
    gitRoot,
    input.rootDevice,
    input.rootInode,
    input.checkpoint,
    input.signal,
  )
  if (input.projectBusy) {
    blockers.unshift('Wait for the active Agent Run in this Project to finish before restoring.')
  }

  const liveSnapshot = await captureTreeSnapshot(
    input.canonicalRoot,
    input.storageRoot,
    input.signal,
    {
      topLevel: gitRoot,
      ...(input.repoPrefix ? { repoPrefix: input.repoPrefix } : {}),
      gitDir: input.gitDir,
      ...(input.gitCommonDir ? { gitCommonDir: input.gitCommonDir } : {}),
      gitObjectsDir: input.gitObjectsDir,
      protectedLiveDbScope: input.protectedLiveDbScope,
      ephemeralPreview: true,
    },
  )
  try {
    if (liveSnapshot.skippedPaths.length > 0) {
      blockers.push(
        'One or more live workspace files exceed the 64 MiB limit and cannot be backed up into a protective checkpoint.',
      )
    }
    const delta = refValid
      ? await diffTrees(gitRoot, liveSnapshot.treeOid, input.checkpoint.treeOid, input.signal, {
          preSkippedPaths: liveSnapshot.skippedPaths,
          postSkippedPaths: input.checkpoint.skippedPaths,
          computeSha256: false,
          allowBinaryUndo: true,
          ...(liveSnapshot.objectEnv ? { objectEnv: liveSnapshot.objectEnv } : {}),
        })
      : { files: [], truncated: false }

    const plannedDeletes = collectPlannedDeletes(delta.files)
    const ctx: RestoreContext = {
      root: input.canonicalRoot,
      gitRoot,
      rootDevice: input.rootDevice,
      rootInode: input.rootInode,
      protectedDb: input.protectedLiveDbScope,
      plannedDeletes,
      signal: input.signal,
    }

    const files: SessionCheckpointRestorePreviewFile[] = []
    let modifiedCount = 0
    let restoredCount = 0
    let deletedCount = 0
    for (const entry of delta.files) {
      input.signal.throwIfAborted()
      if (entry.reason !== null) {
        blockers.push(truncateBlocker(`${entry.path}: ${entry.reason}`))
      } else {
        try {
          await inspectPathInsideRoot(ctx, entry.path)
          if (entry.previousPath !== null) await inspectPathInsideRoot(ctx, entry.previousPath)
          if (
            (entry.kind === 'added' || entry.kind === 'renamed') &&
            !plannedDeletes.has(entry.path) &&
            (await readLiveRegularFile(ctx, entry.path, input.signal)).exists
          ) {
            blockers.push(
              truncateBlocker(
                `${entry.path}: A local ignored or untracked file already exists on disk and would be overwritten.`,
              ),
            )
          }
        } catch (error) {
          blockers.push(
            truncateBlocker(error instanceof Error ? error.message : 'Target path is blocked.'),
          )
        }
      }
      const action: SessionCheckpointRestorePreviewFile['action'] =
        entry.kind === 'deleted' ? 'delete' : entry.kind === 'added' ? 'restore' : 'modify'
      if (action === 'delete') deletedCount += 1
      else if (action === 'restore') restoredCount += 1
      else modifiedCount += 1
      files.push({
        path: entry.path,
        previousPath: entry.previousPath,
        action,
        additions: entry.additions,
        deletions: entry.deletions,
      })
    }
    if (delta.truncated) {
      blockers.push(
        `Restore affects more than ${WORKSPACE_CHANGE_FILES} files; restore through Git directly to avoid a partial rollback.`,
      )
    }

    return buildBoundedRestorePreview({
      checkpoint: toPublicSessionCheckpoint(input.checkpoint),
      liveTreeOid: liveSnapshot.treeOid,
      alreadyMatches: liveSnapshot.treeOid === input.checkpoint.treeOid && files.length === 0,
      fileCount: files.length,
      modifiedCount,
      restoredCount,
      deletedCount,
      files,
      truncated: delta.truncated,
      nativeContextPolicy: 'workspace_files_only',
      notice: CHECKPOINT_RESTORE_NOTICE,
      blockers: blockers.slice(0, 16),
      ...(input.forkEligibility !== undefined ? { forkEligibility: input.forkEligibility } : {}),
      ...(input.targetAnchor !== undefined ? { targetAnchor: input.targetAnchor } : {}),
    })
  } finally {
    await liveSnapshot.cleanup()
  }
}

function truncatePreviewText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value
  if (maxChars <= 0) return ''
  let end = maxChars
  if (end > 1) {
    const last = value.charCodeAt(end - 1)
    if (last >= 0xd800 && last <= 0xdbff) end -= 1
  }
  return value.slice(0, end)
}

export function buildBoundedRestorePreview(
  input: SessionCheckpointRestorePreview,
): SessionCheckpointRestorePreview {
  const candidate: SessionCheckpointRestorePreview = {
    ...input,
    files: input.files.slice(0, WORKSPACE_CHANGE_FILES).map((file) => ({
      path: truncatePreviewText(file.path, 4096) || '/',
      previousPath:
        file.previousPath === null ? null : truncatePreviewText(file.previousPath, 4096) || null,
      action: file.action,
      additions: file.additions,
      deletions: file.deletions,
    })),
    notice: truncatePreviewText(input.notice, 1024) || CHECKPOINT_RESTORE_NOTICE,
    blockers: input.blockers
      .slice(0, 16)
      .map((item) => truncatePreviewText(item, 512))
      .filter((item) => item.length > 0),
    ...(input.forkEligibility !== undefined
      ? {
          forkEligibility: {
            ...input.forkEligibility,
            reason:
              input.forkEligibility.reason === null
                ? null
                : truncatePreviewText(input.forkEligibility.reason, 512) || null,
          },
        }
      : {}),
    ...(input.targetAnchor !== undefined
      ? {
          targetAnchor:
            input.targetAnchor === null
              ? null
              : {
                  ...input.targetAnchor,
                  preview: truncatePreviewText(input.targetAnchor.preview, 256),
                },
        }
      : {}),
  }
  if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > CHECKPOINT_RESTORE_PREVIEW_BYTES) {
    const baseBytes = Buffer.byteLength(
      JSON.stringify({ ...candidate, files: [], truncated: true }),
      'utf8',
    )
    const keptFiles: SessionCheckpointRestorePreview['files'] = []
    let usedBytes = baseBytes
    for (const item of candidate.files) {
      const itemBytes =
        Buffer.byteLength(JSON.stringify(item), 'utf8') + (keptFiles.length > 0 ? 1 : 0)
      if (usedBytes + itemBytes > CHECKPOINT_RESTORE_PREVIEW_BYTES) break
      keptFiles.push(item)
      usedBytes += itemBytes
    }
    candidate.files = keptFiles
    candidate.truncated = true
  }
  while (
    candidate.blockers.length > 1 &&
    Buffer.byteLength(JSON.stringify(candidate), 'utf8') > CHECKPOINT_RESTORE_PREVIEW_BYTES
  ) {
    candidate.blockers.pop()
  }
  return sessionCheckpointRestorePreviewSchema.parse(candidate)
}

async function planCheckpointDelta(
  input: Pick<
    CheckpointRestoreBaseInput,
    'canonicalRoot' | 'rootDevice' | 'rootInode' | 'protectedLiveDbScope' | 'checkpoint' | 'signal'
  > & {
    deadlineAt: number
    protectedDirs?: ReadonlySet<string> | undefined
  },
  gitRoot: string,
  liveTreeOid: string,
) {
  const delta = await diffTrees(gitRoot, liveTreeOid, input.checkpoint.treeOid, input.signal, {
    postSkippedPaths: input.checkpoint.skippedPaths,
    computeSha256: false,
    allowBinaryUndo: true,
    enforceRoundBudget: true,
  })
  if (delta.truncated)
    fail('CONFLICT', `Restore exceeds the ${WORKSPACE_CHANGE_FILES}-file safety limit.`)

  const plannedDeletes = collectPlannedDeletes(delta.files)
  const ctx: RestoreContext = {
    root: input.canonicalRoot,
    gitRoot,
    rootDevice: input.rootDevice,
    rootInode: input.rootInode,
    protectedDb: input.protectedLiveDbScope,
    protectedDirs: input.protectedDirs,
    plannedDeletes,
    plannedEmptyDirs: new Set(),
    signal: input.signal,
    deadlineAt: input.deadlineAt,
  }
  const plan = createActionPlanner('Checkpoint restore')

  for (const entry of delta.files) {
    input.signal.throwIfAborted()
    if (entry.reason !== null) fail('CONFLICT', `${entry.path}: ${entry.reason}`)
    assertNotProtectedLiveDb(ctx.root, entry.path, ctx.protectedDb)
    let renameSourceMode: number | undefined
    if (entry.previousPath !== null) {
      assertNotProtectedLiveDb(ctx.root, entry.previousPath, ctx.protectedDb)
      const prevLive = await readLiveRegularFile(ctx, entry.previousPath, input.signal)
      assertLiveMatchesSnapshot(
        prevLive,
        entry.previousPath,
        entry.before.bytes,
        entry.beforeBlobOid,
      )
      renameSourceMode = prevLive.mode
      plan.pushDelete(entry.previousPath, prevLive)
    }
    const live = await readLiveRegularFile(ctx, entry.path, input.signal)
    if (entry.kind === 'deleted') {
      assertLiveMatchesSnapshot(live, entry.path, entry.before.bytes, entry.beforeBlobOid)
      plan.pushDelete(entry.path, live)
      continue
    }
    if (entry.afterBlobOid === null)
      fail('CONFLICT', `Target snapshot bytes for ${entry.path} are unavailable.`)
    if (
      (entry.kind === 'added' || entry.kind === 'renamed') &&
      !plannedDeletes.has(entry.path) &&
      live.exists
    ) {
      fail('CONFLICT', `Refusing to overwrite existing ignored or untracked file at ${entry.path}.`)
    }
    if (entry.kind === 'modified') {
      assertLiveMatchesSnapshot(live, entry.path, entry.before.bytes, entry.beforeBlobOid)
    }
    const execChanged = ((entry.before.mode & 0o111) !== 0) !== ((entry.after.mode & 0o111) !== 0)
    const baseMode = live.exists ? live.mode : renameSourceMode
    const targetMode =
      baseMode !== undefined
        ? computeUndoMode(baseMode, entry.after.mode, execChanged)
        : entry.after.mode || 0o644
    plan.pushWrite(
      entry.path,
      { kind: 'blob', oid: entry.afterBlobOid, expectedBytes: entry.after.bytes },
      targetMode,
      live,
    )
  }

  return { ctx, plan, delta }
}

/** Only for an unbound checkout. The manager owns rollback of the entire checkout. */
export async function materializeCheckpointIntoWorktree(input: {
  sourceRoot: VerifiedGitRoot
  targetRoot: VerifiedGitRoot
  liveTreeOid: string
  checkpoint: SessionCheckpointRecord
  protectedDb: ProtectedLiveDbScope
  signal: AbortSignal
  timeoutMs?: number
}) {
  const { sourceRoot: source, targetRoot: target, checkpoint, signal } = input
  const deadlineAt = performance.now() + (input.timeoutMs ?? WORKSPACE_OPERATION_TIMEOUT_MS)
  if (
    source.scopeRoot === target.scopeRoot ||
    source.gitCommonDir !== target.gitCommonDir ||
    source.gitDir === target.gitDir ||
    source.repoPrefix !== target.repoPrefix ||
    !checkpoint.headCommitOid ||
    checkpoint.rootDevice !== source.rootDevice ||
    checkpoint.rootInode !== source.rootInode ||
    checkpoint.skippedPaths.length
  )
    fail(
      'CONFLICT',
      'A complete checkpoint and a distinct checkout of the same project are required.',
    )
  await verifyRootIdentity(source.scopeRoot, source.rootDevice, source.rootInode)
  await verifyRootIdentity(target.scopeRoot, target.rootDevice, target.rootInode)
  const { blockers } = await checkCheckpointPreconditions(
    source.topLevel,
    source.rootDevice,
    source.rootInode,
    checkpoint,
    signal,
  )
  if (blockers.length) fail('CONFLICT', blockers[0]!)
  const head = await revParseQuiet(target.topLevel, 'HEAD^{commit}', signal)
  if (head !== checkpoint.headCommitOid)
    fail('CONFLICT', 'The isolated checkout is not at the checkpoint base.')
  // Checkout filters may have transformed HEAD blobs (for example text eol=crlf).
  const tree = input.liveTreeOid
  if (tree === checkpoint.treeOid) return
  const { ctx, plan } = await planCheckpointDelta(
    {
      canonicalRoot: target.scopeRoot,
      rootDevice: target.rootDevice,
      rootInode: target.rootInode,
      protectedLiveDbScope: input.protectedDb,
      checkpoint,
      signal,
      deadlineAt,
    },
    target.topLevel,
    tree,
  )
  await commitAndApplyDiskPlan({
    label: 'Isolated checkpoint fork',
    ctx,
    actions: plan.actions,
    signal,
    deadlineAt,
    captureProtectiveCheckpoint: async () => null,
    onBeforeFirstWrite: async () => randomUUID(),
  })
}

export async function executeCheckpointRestore(
  input: CheckpointRestoreBaseInput & {
    expectedLiveTreeOid?: string
    deadlineAt: number
    protectedDirs?: ReadonlySet<string> | undefined
    validatePlannedPaths?: ((plannedPaths: string[]) => void) | undefined
    captureProtectiveCheckpoint: (
      liveSnapshot: SnapshotMetadata,
    ) => Promise<SessionCheckpointRecord>
    onBeforeFirstWrite: (
      plannedPaths: string[],
      protectiveCheckpointId: string | null,
    ) => Promise<string>
    onDiskMutated?: () => void
  },
): Promise<{
  liveTreeOidBefore: string
  protectiveCheckpoint: SessionCheckpoint | null
  appliedFileCount: number
  appliedFiles: Array<{ path: string; action: 'modify' | 'restore' | 'delete' }>
  opId: string | null
}> {
  const gitRoot = input.topLevel ?? input.canonicalRoot
  await verifyRootIdentity(input.canonicalRoot, input.rootDevice, input.rootInode)
  const { blockers } = await checkCheckpointPreconditions(
    gitRoot,
    input.rootDevice,
    input.rootInode,
    input.checkpoint,
    input.signal,
  )
  if (blockers.length > 0) fail('CONFLICT', blockers[0]!)

  const liveSnapshot = await captureTreeSnapshot(
    input.canonicalRoot,
    input.storageRoot,
    input.signal,
    {
      topLevel: gitRoot,
      ...(input.repoPrefix ? { repoPrefix: input.repoPrefix } : {}),
      gitDir: input.gitDir,
      ...(input.gitCommonDir ? { gitCommonDir: input.gitCommonDir } : {}),
      protectedLiveDbScope: input.protectedLiveDbScope,
    },
  )
  if (input.expectedLiveTreeOid && liveSnapshot.treeOid !== input.expectedLiveTreeOid) {
    fail(
      'CONFLICT',
      'Workspace files changed since the restore preview was generated. Refresh the preview and try again.',
    )
  }
  if (liveSnapshot.skippedPaths.length > 0) {
    fail(
      'CONFLICT',
      'Cannot restore automatically while files larger than 64 MiB are present in the working tree.',
    )
  }
  if (
    liveSnapshot.treeOid === input.checkpoint.treeOid &&
    input.checkpoint.skippedPaths.length === 0
  ) {
    return {
      liveTreeOidBefore: liveSnapshot.treeOid,
      protectiveCheckpoint: null,
      appliedFileCount: 0,
      appliedFiles: [],
      opId: null,
    }
  }

  const { ctx, plan, delta } = await planCheckpointDelta(input, gitRoot, liveSnapshot.treeOid)

  const applied = await commitAndApplyDiskPlan({
    label: 'Checkpoint restore',
    ctx,
    actions: plan.actions,
    signal: input.signal,
    deadlineAt: input.deadlineAt,
    ...(input.validatePlannedPaths ? { validatePlannedPaths: input.validatePlannedPaths } : {}),
    captureProtectiveCheckpoint: () => input.captureProtectiveCheckpoint(liveSnapshot),
    onBeforeFirstWrite: input.onBeforeFirstWrite,
    ...(input.onDiskMutated ? { onDiskMutated: input.onDiskMutated } : {}),
  })
  const appliedFiles: Array<{ path: string; action: 'modify' | 'restore' | 'delete' }> =
    delta.files.map((entry) => ({
      path: entry.path,
      action: entry.kind === 'deleted' ? 'delete' : entry.kind === 'added' ? 'restore' : 'modify',
    }))
  return {
    liveTreeOidBefore: liveSnapshot.treeOid,
    protectiveCheckpoint: applied.protectiveCheckpoint
      ? toPublicSessionCheckpoint(applied.protectiveCheckpoint)
      : null,
    appliedFileCount: applied.appliedCount,
    appliedFiles,
    opId: applied.opId,
  }
}

async function resolveUndoSource(
  canonicalRoot: string,
  storageRoot: string,
  relPath: string,
  liveBytes: Buffer,
  beforeBytes: Buffer,
  afterBytes: Buffer,
  beforeBlobOid: string,
  signal: AbortSignal,
): Promise<DiskAction['source'] & {}> {
  if (liveBytes.equals(afterBytes)) {
    return { kind: 'blob', oid: beforeBlobOid, expectedBytes: beforeBytes.length }
  }
  if (beforeBytes.equals(afterBytes)) return { kind: 'bytes', bytes: liveBytes }
  if (liveBytes.includes(0) || afterBytes.includes(0) || beforeBytes.includes(0)) {
    fail(
      'CONFLICT',
      `Cannot merge changes in binary file ${relPath} because it was modified after this round.`,
    )
  }
  const merged = await mergeThreeWay(
    canonicalRoot,
    storageRoot,
    liveBytes,
    afterBytes,
    beforeBytes,
    signal,
  )
  if (!merged.clean) {
    fail('CONFLICT', `Cannot undo ${relPath} cleanly because later edits conflict with this round.`)
  }
  return { kind: 'bytes', bytes: merged.mergedBytes }
}

function isWithinRoot(canonicalRoot: string, targetPath: string): boolean {
  return targetPath === canonicalRoot || targetPath.startsWith(`${canonicalRoot}${sep}`)
}

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
}
