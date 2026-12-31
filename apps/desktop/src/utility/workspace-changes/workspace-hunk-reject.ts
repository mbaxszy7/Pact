import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { PactDrizzleTransaction, SessionCheckpointRecord } from '@pact/persistence'

import {
  WORKSPACE_FILE_BYTES,
  gitOidSchema,
  validateRemoteWorkspaceRelativePath,
  workspaceHunkRejectInputSchema,
  workspaceHunkRejectResultSchema,
  type WorkspaceHunkOverlapComment,
  type WorkspaceHunkRejectInput,
  type WorkspaceHunkRejectResult,
} from '@pact/contracts'

import {
  captureTreeSnapshot,
  diffTrees,
  readBlobBytes,
  readTreeEntriesForPaths,
  resolveHeadSubtreeOid,
  revParseQuiet,
  validateRemoteScopedRelativePath,
  type ProtectedLiveDbScope,
  type SnapshotMetadata,
  type TreeDiffResult,
  type VerifiedGitRoot,
} from './git-checkpoint-store'
import { hasTrackedProtectedDbInHead } from './git-raw-snapshot-helpers'
import {
  attributeEnabled,
  captureUncommittedTree,
  parseLfsPointer,
  readUncommittedAttributes,
} from './git-uncommitted-tree'
import { verifyRestoreEndpoints, verifyPublishHead } from './workspace-checkpoint-ops'
import {
  readEffectiveUncommittedGitConfig,
  readRepoDriverDisableArgs,
  workspaceGitBuffer,
  WorkspaceGitCommandError,
} from './workspace-git'
import {
  commitAndApplyDiskPlan,
  computeUndoMode,
  createActionPlanner,
  readLiveRegularFile,
  validateSafeRelativePath,
  verifyRootIdentity,
  WorkspaceChangeError,
  type RestoreContext,
} from './workspace-restore-engine'

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

// Monaco counts CRLF as one break and lone CR/LF as one each, including a final empty line.
// Keep only the selected boundaries and the separator immediately before the first line.
function scanRawLines(
  bytes: Buffer,
  signal?: AbortSignal,
  deadlineAt?: number,
  startLine = 1,
  endLine = 0,
) {
  let lineTotal = 1
  let start = 0
  let precedingBreak = 0
  let end = bytes.length
  let nextCheck = 0
  for (let i = 0; i <= bytes.length; i++) {
    if (i >= nextCheck) {
      signal?.throwIfAborted()
      if (deadlineAt !== undefined && performance.now() >= deadlineAt) {
        throw new WorkspaceChangeError(
          'TIMEOUT',
          'Reject exceeded its deadline while scanning lines.',
        )
      }
      nextCheck = i + 65536
    }
    const ch = bytes[i]
    if (ch !== 0x0d && ch !== 0x0a) continue
    const breakStart = i
    if (ch === 0x0d && bytes[i + 1] === 0x0a) i++
    if (lineTotal === endLine) end = i + 1
    lineTotal++
    if (lineTotal === startLine) {
      start = i + 1
      precedingBreak = breakStart
    }
  }
  return { lineTotal, start, precedingBreak, end }
}

export function sliceRawLineRange(
  bytes: Buffer,
  startLine: number,
  lineCount: number,
  signal?: AbortSignal,
  deadlineAt?: number,
): { byteStart: number; byteEnd: number; slice: Buffer } {
  const endLine = startLine + lineCount - 1
  const { lineTotal, start, precedingBreak, end } = scanRawLines(
    bytes,
    signal,
    deadlineAt,
    startLine,
    endLine,
  )
  if (startLine < 1 || lineCount < 0 || endLine > lineTotal) {
    throw new WorkspaceChangeError(
      'CONFLICT',
      'The selected hunk line range no longer matches the file on disk. Refresh and try again.',
    )
  }
  // EOF replacements own the preceding EOL. Empty insertions never consume it.
  const byteStart =
    lineCount === 0
      ? startLine > lineTotal
        ? bytes.length
        : start
      : endLine === lineTotal
        ? precedingBreak
        : start
  const byteEnd = lineCount === 0 ? byteStart : end
  return { byteStart, byteEnd, slice: bytes.subarray(byteStart, byteEnd) }
}

function validatePartialHunk(origLineCount: number, modLineCount: number): void {
  if (origLineCount === 0 && modLineCount === 0) {
    throw new WorkspaceChangeError('VALIDATION', 'A partial reject requires a non-empty hunk.')
  }
}

/**
 * Pure raw-byte hunk splice verified by 4 SHA-256 digests (`expectedBeforeSha256`,
 * `expectedLiveSha256`, `hunkBeforeSha256`, `hunkAfterSha256`).
 */
export function spliceRejectedHunkBytes(input: {
  signal?: AbortSignal
  deadlineAt?: number
  beforeBytes: Buffer
  liveBytes: Buffer
  origStartLine: number
  origLineCount: number
  modStartLine: number
  modLineCount: number
  expectedBeforeSha256: string
  expectedLiveSha256: string
  hunkBeforeSha256: string
  hunkAfterSha256: string
}): { nextBytes: Buffer; nextSha256: string } {
  validatePartialHunk(input.origLineCount, input.modLineCount)
  if (sha256Hex(input.beforeBytes) !== input.expectedBeforeSha256) {
    throw new WorkspaceChangeError(
      'CONFLICT',
      'The baseline version of this file changed. Refresh the diff and try again.',
    )
  }
  if (sha256Hex(input.liveBytes) !== input.expectedLiveSha256) {
    throw new WorkspaceChangeError(
      'CONFLICT',
      'This file changed on disk since the diff was loaded. Refresh and try again.',
    )
  }
  if (input.beforeBytes.includes(0) || input.liveBytes.includes(0)) {
    throw new WorkspaceChangeError('VALIDATION', 'Binary files do not support partial hunk reject.')
  }

  const beforeRange = sliceRawLineRange(
    input.beforeBytes,
    input.origStartLine,
    input.origLineCount,
    input.signal,
    input.deadlineAt,
  )
  const liveRange = sliceRawLineRange(
    input.liveBytes,
    input.modStartLine,
    input.modLineCount,
    input.signal,
    input.deadlineAt,
  )

  if (sha256Hex(beforeRange.slice) !== input.hunkBeforeSha256) {
    throw new WorkspaceChangeError(
      'CONFLICT',
      'The baseline hunk content changed. Refresh the diff and try again.',
    )
  }
  if (sha256Hex(liveRange.slice) !== input.hunkAfterSha256) {
    throw new WorkspaceChangeError(
      'CONFLICT',
      'The file content in this hunk changed on disk. Refresh the diff and try again.',
    )
  }

  const prefix = input.liveBytes.subarray(0, liveRange.byteStart)
  const suffix = input.liveBytes.subarray(liveRange.byteEnd)
  const parts: Buffer[] = []
  if (prefix.length > 0) parts.push(prefix)
  if (beforeRange.slice.length > 0) parts.push(beforeRange.slice)
  if (suffix.length > 0) parts.push(suffix)

  const nextBytes = Buffer.concat(parts)
  if (nextBytes.length > WORKSPACE_FILE_BYTES) {
    throw new WorkspaceChangeError('CONFLICT', 'The resulting file exceeds the 64 MiB limit.')
  }
  return { nextBytes, nextSha256: sha256Hex(nextBytes) }
}

function parseGitFileMode(mode: string | undefined): number {
  if (mode === '100755') return 0o755
  return 0o644
}

class DraftConfirmationRequired extends Error {
  constructor(
    readonly result: WorkspaceHunkRejectResult,
    readonly protectiveCheckpointId: string | null,
  ) {
    super('Draft comments changed before the first write.')
  }
}

interface RejectDraftSync {
  filePath: string
  preRejectLiveSha256: string | null
  expectedCommentsRevision: number | undefined
  newLiveContent: string | null
  newLiveSha256: string | null
  discardCommentIds: readonly string[]
}

export async function executeWorkspaceHunkReject(input: {
  remoteRestricted?: boolean | undefined
  request: WorkspaceHunkRejectInput
  verifiedRoot: VerifiedGitRoot
  storageRoot: string
  protectedDb: ProtectedLiveDbScope
  protectedDirs?: ReadonlySet<string> | undefined
  generation?: number
  baselineCheckpoint: SessionCheckpointRecord | null
  latestCheckpoint?: SessionCheckpointRecord | null
  assertBinding?: (() => void) | undefined
  signal: AbortSignal
  deadlineAt: number
  findOverlappingDrafts: RejectHunkCommitOptions['findOverlappingDrafts']
  captureProtectiveCheckpoint: (snapshot: SnapshotMetadata) => Promise<SessionCheckpointRecord>
  beginOp: (params: { protectiveCheckpointId: string | null; targets: string[] }) => Promise<string>
  completeOp: (
    params: RejectDraftSync & {
      opId: string
      protectiveCheckpointId: string | null
    },
  ) => {
    discardedCommentIds: string[]
    reanchoredCommentCount: number
    commentsRevision?: number | undefined
  }
  onDiskMutated: () => void
}): Promise<{
  result: WorkspaceHunkRejectResult
  protectiveCheckpointId: string | null
}> {
  const { request, verifiedRoot, storageRoot, protectedDb, signal, deadlineAt } = input
  const safePath = validateSafeRelativePath(request.path)
  const checkRemotePath = (path: string) => {
    if (!input.remoteRestricted) return
    const checked = validateRemoteScopedRelativePath(path, verifiedRoot.repoPrefix)
    if (!checked.ok) throw new WorkspaceChangeError('PERMISSION_DENIED', checked.reason)
  }
  checkRemotePath(safePath)
  const wholeFile = Boolean(request.wholeFile)
  if (!wholeFile) validatePartialHunk(request.origLineCount, request.modLineCount)

  await verifyRootIdentity(verifiedRoot.scopeRoot, verifiedRoot.rootDevice, verifiedRoot.rootInode)

  const requestedDiscard = new Set(request.discardOverlappingDraftCommentIds)
  const checkDrafts = (rejectWholeFile: boolean) => {
    const snapshot = input.findOverlappingDrafts?.({
      filePath: safePath,
      modStartLine: request.modStartLine,
      modLineCount: request.modLineCount,
      wholeFile: rejectWholeFile,
    })
    if (!snapshot?.overlappingComments.length) return { discardCommentIds: [] }
    const { commentsRevision, overlappingComments } = snapshot
    const ids = overlappingComments.map((item) => item.id)
    if (
      commentsRevision === request.expectedCommentsRevision &&
      ids.every((id) => requestedDiscard.has(id))
    ) {
      return { discardCommentIds: ids }
    }
    return {
      confirmation: workspaceHunkRejectResultSchema.parse({
        status: 'confirm_comment_discard',
        path: safePath,
        commentsRevision,
        overlappingDraftCommentIds: ids,
        overlappingComments,
      }),
    }
  }

  // Reject stale authorizations before creating a protective checkpoint.
  const preflight = checkDrafts(wholeFile)
  if (preflight.confirmation) {
    return { protectiveCheckpointId: null, result: preflight.confirmation }
  }

  const readExpectedHead = async (): Promise<string | null> => {
    const rawHead = await revParseQuiet(verifiedRoot.topLevel, 'HEAD^{commit}', signal)
    const headCommitOid = rawHead ? gitOidSchema.parse(rawHead) : null
    if (request.scopeKey !== `uncommitted:${headCommitOid ?? 'unborn'}`) {
      throw new WorkspaceChangeError(
        'CONFLICT',
        'HEAD changed since this diff was loaded. Refresh the diff and try again.',
      )
    }
    return headCommitOid
  }

  // 2. Resolve baseline tree OID according to scope (`session` vs `uncommitted`).
  const headCommitOid = request.scope === 'uncommitted' ? await readExpectedHead() : null
  const sessionHeadConflict =
    'Cannot reject this Session change because Git HEAD moved since the Session baseline was recorded.'
  const checkSessionHead = (snapshot?: SnapshotMetadata | 'publish') => {
    const { baselineCheckpoint, latestCheckpoint } = input
    if (!baselineCheckpoint || !latestCheckpoint)
      throw new WorkspaceChangeError('CONFLICT', sessionHeadConflict)
    input.assertBinding?.()
    if (snapshot === 'publish')
      return verifyPublishHead(
        verifiedRoot,
        baselineCheckpoint.headCommitOid,
        signal,
        sessionHeadConflict,
      )
    return verifyRestoreEndpoints(
      verifiedRoot,
      input.generation ?? 0,
      [baselineCheckpoint, latestCheckpoint],
      signal,
      sessionHeadConflict,
      snapshot,
    )
  }
  let beforeTreeOid: string | null = null
  if (request.scope === 'session') {
    if (!input.baselineCheckpoint) {
      throw new WorkspaceChangeError('VALIDATION', 'No Session Checkpoint baseline exists yet.')
    }
    const expectedScopeKey = `baseline:${input.baselineCheckpoint.id}`
    if (request.scopeKey !== expectedScopeKey) {
      throw new WorkspaceChangeError(
        'CONFLICT',
        'The Session review scope changed. Refresh the diff and try again.',
      )
    }
    await checkSessionHead()
    if (input.baselineCheckpoint.skippedPaths.includes(safePath)) {
      throw new WorkspaceChangeError(
        'CONFLICT',
        'The baseline skipped this file. Reject is unavailable.',
      )
    }
    beforeTreeOid = input.baselineCheckpoint.treeOid
  } else {
    beforeTreeOid =
      headCommitOid !== null
        ? await resolveHeadSubtreeOid(
            verifiedRoot.topLevel,
            headCommitOid,
            verifiedRoot.repoPrefix,
            signal,
          )
        : null
  }

  // 3. Read baseline blob (if present) and live disk file.
  let beforeBytes: Buffer | null = null
  let beforeMode = 0o644
  if (beforeTreeOid !== null) {
    const entries = await readTreeEntriesForPaths(
      verifiedRoot.topLevel,
      beforeTreeOid,
      [safePath],
      signal,
    )
    const entry = entries.get(safePath)
    if (entry) {
      if (entry.mode !== '100644' && entry.mode !== '100755') {
        throw new WorkspaceChangeError(
          'PERMISSION_DENIED',
          `Cannot reject non-regular Git entry at ${safePath}.`,
        )
      }
      beforeMode = parseGitFileMode(entry.mode)
      beforeBytes = await readBlobBytes(verifiedRoot.topLevel, entry.oid, signal)
    }
  }

  // HEAD holds clean-filter output. Writing it verbatim can replace a materialized
  // payload with a pointer or splice incompatible encodings into the working file.
  const assertSafeHeadWrite = async (checkHead: boolean) => {
    if (beforeBytes === null) return
    const unsafe = async (args?: readonly string[], cleanGitDir?: string) => {
      const attrs = (
        await readUncommittedAttributes(verifiedRoot, [safePath], signal, args, cleanGitDir)
      ).get(safePath)!
      const encoding = attrs['working-tree-encoding']
      return (
        attributeEnabled(attrs.filter) ||
        (attributeEnabled(encoding) && !/^utf-8$/iu.test(encoding))
      )
    }
    const unsafeHead = async (cleanGitDir?: string) => {
      if (!headCommitOid) return false
      try {
        return await unsafe(['--source', headCommitOid], cleanGitDir)
      } catch (error) {
        if (!(error instanceof WorkspaceGitCommandError && error.exitCode === 129)) throw error
        // Older Git cannot query historical attributes. Require unchanged attribute files.
        const root = verifiedRoot.topLevel
        const drivers = await readRepoDriverDisableArgs(root, signal)
        const { stdout } = await workspaceGitBuffer(
          [
            ...drivers,
            'diff-index',
            '--no-ext-diff',
            '--no-textconv',
            '--name-only',
            '-z',
            headCommitOid,
            '--',
            ':(glob)**/.gitattributes',
            '.gitattributes',
          ],
          root,
          signal,
        )
        return stdout.length !== 0
      }
    }
    const unsafeViews = async (cleanGitDir?: string) => {
      // Drain every query before removing the isolated Git directory.
      const results = await Promise.allSettled([
        unsafe([], cleanGitDir),
        unsafe(['--cached'], cleanGitDir),
        ...(checkHead ? [unsafeHead(cleanGitDir)] : []),
      ])
      return results.some((result) => {
        if (result.status === 'rejected') throw result.reason
        return result.value
      })
    }
    // info/attributes has higher priority than even --source. Repeat without that overlay.
    const unsafeWithoutInfo = async () => {
      const dirs = new Set([verifiedRoot.gitCommonDir, verifiedRoot.gitDir])
      const found = await Promise.all(
        [...dirs].map((dir) =>
          lstat(join(dir, 'info', 'attributes')).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error
            return null
          }),
        ),
      )
      if (!found.some(Boolean)) return false
      const work = join(storageRoot, 'work')
      await mkdir(work, { recursive: true, mode: 0o700 })
      const dir = await mkdtemp(join(work, 'attr-'))
      try {
        const { ignoreCase } = await readEffectiveUncommittedGitConfig(
          verifiedRoot.topLevel,
          signal,
        )
        const config =
          `[core]\n\tignorecase = ${ignoreCase}\n` +
          (headCommitOid?.length === 64
            ? 'repositoryformatversion = 1\n[extensions]\nobjectformat = sha256\n'
            : 'repositoryformatversion = 0\n')
        await mkdir(join(dir, 'objects'))
        await mkdir(join(dir, 'refs'))
        await writeFile(join(dir, 'HEAD'), 'ref: refs/heads/main\n', { flag: 'wx' })
        await writeFile(join(dir, 'config'), config, { flag: 'wx' })
        return await unsafeViews(dir)
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 2 })
      }
    }
    if (parseLfsPointer(beforeBytes) || (await unsafeViews()) || (await unsafeWithoutInfo())) {
      throw new WorkspaceChangeError(
        'VALIDATION',
        'Reject cannot safely write Git LFS pointers, filtered content or encoded HEAD bytes to the working tree.',
      )
    }
  }
  if (request.scope === 'uncommitted') await assertSafeHeadWrite(true)

  if (request.scope === 'session' && input.baselineCheckpoint?.incomplete && beforeBytes === null) {
    throw new WorkspaceChangeError(
      'CONFLICT',
      'The incomplete baseline cannot establish that this file was absent.',
    )
  }

  const ctx: RestoreContext = {
    root: verifiedRoot.scopeRoot,
    gitRoot: verifiedRoot.topLevel,
    rootDevice: verifiedRoot.rootDevice,
    rootInode: verifiedRoot.rootInode,
    protectedDb,
    protectedDirs: input.protectedDirs,
    plannedDeletes: new Set(wholeFile && beforeBytes === null ? [safePath] : []),
    signal,
    deadlineAt,
  }
  const live = await readLiveRegularFile(ctx, safePath, signal)

  const actualBeforeSha = beforeBytes ? sha256Hex(beforeBytes) : null
  const actualLiveSha = live.exists ? live.sha256 : null
  if (actualBeforeSha !== request.expectedBeforeSha256) {
    throw new WorkspaceChangeError(
      'CONFLICT',
      'The baseline version of this file changed. Refresh the diff and try again.',
    )
  }
  if (actualLiveSha !== request.expectedLiveSha256) {
    throw new WorkspaceChangeError(
      'CONFLICT',
      'This file changed on disk since the diff was loaded. Refresh and try again.',
    )
  }

  // 4. Plan disk mutation (`delete` for whole-file added, atomic no-clobber `write` for deleted,
  //    or raw-byte splice `write` for modified hunk/file).
  const planner = createActionPlanner('Reject change')
  let nextBytes: Buffer | null = null
  let nextSha256: string | null = null

  const isSingleHunkAddedFileReject =
    !wholeFile &&
    beforeBytes === null &&
    live.exists &&
    request.origLineCount === 0 &&
    request.modStartLine === 1 &&
    request.modLineCount > 0 &&
    request.modLineCount === scanRawLines(live.bytes, signal, deadlineAt).lineTotal
  const isSingleHunkDeletedFileReject =
    !wholeFile &&
    beforeBytes !== null &&
    !live.exists &&
    request.modLineCount === 0 &&
    request.origStartLine === 1 &&
    request.origLineCount > 0 &&
    request.origLineCount === scanRawLines(beforeBytes, signal, deadlineAt).lineTotal
  const effectiveWholeFile =
    wholeFile || isSingleHunkAddedFileReject || isSingleHunkDeletedFileReject

  if (effectiveWholeFile) {
    const trackFileMode =
      process.platform !== 'win32' &&
      live.exists &&
      (request.expectedLiveExecutable !== undefined || beforeBytes !== null) &&
      (request.scope === 'session' ||
        (await readEffectiveUncommittedGitConfig(verifiedRoot.topLevel, signal)).fileMode)
    const execMask = request.scope === 'uncommitted' ? 0o100 : 0o111
    if (
      trackFileMode &&
      request.expectedLiveExecutable !== undefined &&
      ((live.mode & execMask) !== 0) !== request.expectedLiveExecutable
    ) {
      throw new WorkspaceChangeError(
        'CONFLICT',
        'The executable bit changed since the diff was loaded. Refresh and try again.',
      )
    }
    if (beforeBytes === null) {
      if (!live.exists) {
        return {
          protectiveCheckpointId: null,
          result: workspaceHunkRejectResultSchema.parse({
            status: 'applied',
            path: safePath,
            newLiveSha256: null,
            discardedCommentIds: [],
            reanchoredCommentCount: 0,
          }),
        }
      }
      if (isSingleHunkAddedFileReject) {
        if (request.hunkBeforeSha256 && sha256Hex(Buffer.alloc(0)) !== request.hunkBeforeSha256) {
          throw new WorkspaceChangeError(
            'CONFLICT',
            'The baseline hunk content changed. Refresh the diff and try again.',
          )
        }
        if (request.hunkAfterSha256 && sha256Hex(live.bytes) !== request.hunkAfterSha256) {
          throw new WorkspaceChangeError(
            'CONFLICT',
            'The file content in this hunk changed on disk. Refresh the diff and try again.',
          )
        }
      }
      ctx.plannedDeletes = new Set([safePath])
      planner.pushDelete(safePath, live)
      nextBytes = null
      nextSha256 = null
    } else {
      if (isSingleHunkDeletedFileReject) {
        if (request.hunkBeforeSha256 && sha256Hex(beforeBytes) !== request.hunkBeforeSha256) {
          throw new WorkspaceChangeError(
            'CONFLICT',
            'The baseline hunk content changed. Refresh the diff and try again.',
          )
        }
        if (request.hunkAfterSha256 && sha256Hex(Buffer.alloc(0)) !== request.hunkAfterSha256) {
          throw new WorkspaceChangeError(
            'CONFLICT',
            'The file content in this hunk changed on disk. Refresh the diff and try again.',
          )
        }
      }
      const execChanged =
        trackFileMode && ((live.mode & execMask) !== 0) !== ((beforeMode & execMask) !== 0)
      const targetMode = live.exists
        ? computeUndoMode(live.mode, beforeMode, execChanged)
        : beforeMode
      planner.pushWrite(safePath, { kind: 'bytes', bytes: beforeBytes }, targetMode, live)
      nextBytes = beforeBytes
      nextSha256 = actualBeforeSha
    }
  } else {
    if (!beforeBytes || !live.exists || !request.hunkBeforeSha256 || !request.hunkAfterSha256) {
      throw new WorkspaceChangeError(
        'VALIDATION',
        'Partial hunk rejection requires both baseline and live text versions.',
      )
    }
    const spliced = spliceRejectedHunkBytes({
      signal,
      deadlineAt,
      beforeBytes,
      liveBytes: live.bytes,
      origStartLine: request.origStartLine,
      origLineCount: request.origLineCount,
      modStartLine: request.modStartLine,
      modLineCount: request.modLineCount,
      expectedBeforeSha256: request.expectedBeforeSha256!,
      expectedLiveSha256: request.expectedLiveSha256!,
      hunkBeforeSha256: request.hunkBeforeSha256,
      hunkAfterSha256: request.hunkAfterSha256,
    })
    planner.pushWrite(safePath, { kind: 'bytes', bytes: spliced.nextBytes }, live.mode, live)
    nextBytes = spliced.nextBytes
    nextSha256 = spliced.nextSha256
  }

  const involvesRename = (file: TreeDiffResult['files'][number]) =>
    (file.path === safePath || file.previousPath === safePath) &&
    (file.kind === 'renamed' || file.previousPath !== null)
  const assertNoRename = (diff: TreeDiffResult) => {
    if (
      diff.files.some(involvesRename) ||
      (diff.lookedUpFile && involvesRename(diff.lookedUpFile))
    ) {
      throw new WorkspaceChangeError(
        'CONFLICT',
        'This file is part of a rename. Refresh the diff and review both paths.',
      )
    }
  }
  const checkRenames = async (from: string, to: string, objectEnv?: Record<string, string>) => {
    const diff = await diffTrees(verifiedRoot.topLevel, from, to, signal, {
      computeSha256: false,
      pathFilter: [safePath],
      ...(objectEnv ? { objectEnv } : {}),
    })
    assertNoRename(diff)
  }
  const checkLiveRenames = async () => {
    const liveTree = await captureUncommittedTree({
      storageRoot,
      verifiedRoot,
      protectedDb,
      signal,
      initialHeadCommitOid: headCommitOid,
    })
    try {
      if (liveTree.headCommitOid !== headCommitOid)
        throw new WorkspaceChangeError(
          'CONFLICT',
          'The HEAD commit changed during rejection. Refresh the diff and try again.',
        )
      await checkRenames(liveTree.headTreeOid, liveTree.treeOid, liveTree.objectEnv)
    } finally {
      await liveTree.cleanup()
    }
  }

  // 5. Capture protective checkpoint + execute verified atomic disk plan.
  let discardCommentIds: readonly string[] = []
  const applied = await commitAndApplyDiskPlan({
    label: 'Reject change',
    verifyBeforePublish:
      request.scope === 'session' ? () => checkSessionHead('publish') : undefined,
    ctx,
    actions: planner.actions,
    signal,
    deadlineAt,
    captureProtectiveCheckpoint: async () => {
      input.assertBinding?.()
      const snapshot = await captureTreeSnapshot(verifiedRoot.scopeRoot, storageRoot, signal, {
        topLevel: verifiedRoot.topLevel,
        repoPrefix: verifiedRoot.repoPrefix,
        gitDir: verifiedRoot.gitDir,
        gitCommonDir: verifiedRoot.gitCommonDir,
        gitObjectsDir: verifiedRoot.gitObjectsDir,
        protectedLiveDbScope: protectedDb,
      })
      if (
        request.scope === 'session' &&
        snapshot.headCommitOid !== input.baselineCheckpoint?.headCommitOid
      )
        throw new WorkspaceChangeError('CONFLICT', sessionHeadConflict)
      if (beforeTreeOid !== null) {
        const rawDiff = await diffTrees(
          verifiedRoot.topLevel,
          beforeTreeOid,
          snapshot.treeOid,
          signal,
          {
            computeSha256: false,
            postSkippedPaths: snapshot.skippedPaths,
            ...(snapshot.skippedPathStats
              ? { postSkippedPathStats: snapshot.skippedPathStats }
              : {}),
            lookupPath: safePath,
          },
        )
        assertNoRename(rawDiff)

        // lookupPath indexes destinations only. A truncated page can hide a raw rename source.
        if (rawDiff.truncated && beforeBytes !== null && !rawDiff.lookedUpFile)
          await checkRenames(beforeTreeOid, snapshot.treeOid)

        // Without -B an addition needs a missing source, possibly paired differently after cleaning.
        if (
          request.scope === 'uncommitted' &&
          (!live.exists ||
            rawDiff.truncated ||
            (beforeBytes === null
              ? snapshot.skippedPaths.length > 0 ||
                rawDiff.files.some((file) => file.kind === 'deleted' || file.kind === 'renamed')
              : rawDiff.files.some(
                  (file) =>
                    file.path === safePath && (file.kind === 'added' || file.kind === 'deleted'),
                )))
        ) {
          await checkLiveRenames()
        }
      }
      const created = await input.captureProtectiveCheckpoint(snapshot)
      if (request.scope === 'session') await checkSessionHead(snapshot)
      return created
    },
    onBeforeFirstWrite: async (plannedPaths, protectiveCheckpointId) => {
      if (request.scope === 'uncommitted') {
        if (beforeTreeOid !== null) {
          if (!live.exists) await checkLiveRenames()
          else if (beforeBytes === null) {
            // A new destination needs a missing, type-changed or excluded HEAD source.
            const { topLevel, scopeRoot } = verifiedRoot
            const options = { trustRoot: topLevel }
            const drivers = await readRepoDriverDisableArgs(topLevel, signal)
            const [wtDt, idxDt, hasProtectedDbInHead] = await Promise.all([
              workspaceGitBuffer(
                [
                  ...drivers,
                  '-c',
                  'attr.tree=',
                  'diff-files',
                  '--no-ext-diff',
                  '--ignore-submodules=dirty',
                  '--name-only',
                  '--diff-filter=DT',
                  '-z',
                  '--',
                  '.',
                ],
                scopeRoot,
                signal,
                options,
              ),
              workspaceGitBuffer(
                [
                  'diff-index',
                  '--cached',
                  '--no-ext-diff',
                  '--no-renames',
                  '--diff-filter=DT',
                  '--name-only',
                  '-z',
                  headCommitOid!,
                  '--',
                  '.',
                ],
                scopeRoot,
                signal,
                options,
              ),
              hasTrackedProtectedDbInHead(topLevel, scopeRoot, beforeTreeOid, protectedDb, signal),
            ])
            if (wtDt.stdout.length || idxDt.stdout.length || hasProtectedDbInHead)
              await checkLiveRenames()
          }
        }
        await assertSafeHeadWrite(false)
        await readExpectedHead()
      } else {
        await checkSessionHead()
      }
      for (const path of plannedPaths) checkRemotePath(path)
      // No async gap between checking the latest revision and recording the write intent.
      const latest = checkDrafts(effectiveWholeFile)
      if (latest.confirmation) {
        throw new DraftConfirmationRequired(latest.confirmation, protectiveCheckpointId)
      }
      discardCommentIds = latest.discardCommentIds
      return input.beginOp({ protectiveCheckpointId, targets: plannedPaths })
    },
    onDiskMutated: input.onDiskMutated,
  }).catch((error: unknown) => {
    if (error instanceof DraftConfirmationRequired) return error
    throw error
  })
  if (applied instanceof DraftConfirmationRequired) {
    return { protectiveCheckpointId: applied.protectiveCheckpointId, result: applied.result }
  }

  // 6. Complete op, emit workspace.hunk_rejected, sync unqueued comments, invalidate accepted /review.
  let newLiveContent: string | null = null
  if (nextBytes !== null && !nextBytes.includes(0)) {
    try {
      newLiveContent = new TextDecoder('utf-8', { fatal: true }).decode(nextBytes)
    } catch {
      newLiveContent = null
    }
  }
  const syncSummary = input.completeOp({
    opId: applied.opId,
    filePath: safePath,
    protectiveCheckpointId: applied.protectiveCheckpoint?.id ?? null,
    newLiveContent,
    newLiveSha256: nextSha256,
    preRejectLiveSha256: actualLiveSha,
    expectedCommentsRevision: request.expectedCommentsRevision,
    discardCommentIds,
  })

  return {
    protectiveCheckpointId: applied.protectiveCheckpoint?.id ?? null,
    result: workspaceHunkRejectResultSchema.parse({
      status: 'applied',
      path: safePath,
      newLiveSha256: nextSha256,
      discardedCommentIds: syncSummary.discardedCommentIds,
      reanchoredCommentCount: syncSummary.reanchoredCommentCount,
      ...(syncSummary.commentsRevision !== undefined
        ? { commentsRevision: syncSummary.commentsRevision }
        : {}),
    }),
  }
}

export interface RejectHunkCommitOptions {
  readonly remoteRestricted?: boolean
  readonly findOverlappingDrafts?: (params: {
    filePath: string
    modStartLine: number
    modLineCount: number
    wholeFile: boolean
  }) => { commentsRevision: number; overlappingComments: WorkspaceHunkOverlapComment[] }
  readonly onCommittedInTransaction?: (
    tx: PactDrizzleTransaction,
    now: string,
    params: RejectDraftSync,
  ) => {
    discardedCommentIds: string[]
    reanchoredCommentCount: number
    commentsRevision?: number | undefined
  }
}

export async function runHunkRejectInWriteOp(input: {
  request: WorkspaceHunkRejectInput
  projectId: string
  storageRoot: string
  assertBinding: () => void
  generation: number
  findBaselineCheckpoint: () => SessionCheckpointRecord | null
  findLatestCheckpoint: () => SessionCheckpointRecord | null
  hasOverlappingRecovery: boolean
  verifiedRoot: VerifiedGitRoot
  protectedDb: ProtectedLiveDbScope
  protectedDirs?: ReadonlySet<string> | undefined
  signal: AbortSignal
  deadlineAt: number
  options?: RejectHunkCommitOptions | undefined
  createProtectiveCheckpoint: (snapshot: SnapshotMetadata) => Promise<SessionCheckpointRecord>
  beginOp: (params: {
    kind: 'hunk_reject'
    protectiveCheckpointId: string | null
    targets: string[]
  }) => Promise<string>
  completeHunkRejectOp: <T>(params: {
    opId: string
    sessionId: string
    filePath: string
    scopeKey: string
    hunkKey?: string | undefined
    protectiveCheckpointId: string | null
    onCommittedInTransaction?: (tx: PactDrizzleTransaction, now: string) => T
  }) => T | undefined
  onDiskMutated: () => void
}): Promise<{
  value: WorkspaceHunkRejectResult
  shouldPrune: boolean
  protectCheckpointIds?: readonly string[]
}> {
  if (input.hasOverlappingRecovery) {
    throw new WorkspaceChangeError(
      'WORKSPACE_RECOVERY_REQUIRED',
      'An earlier Undo or Checkpoint Restore did not finish cleanly in this Project. Restore from a Session Checkpoint or verify your files before rejecting changes.',
    )
  }
  const sessionScope = input.request.scope === 'session'
  const outcome = await executeWorkspaceHunkReject({
    remoteRestricted: input.options?.remoteRestricted,
    request: input.request,
    verifiedRoot: input.verifiedRoot,
    storageRoot: input.storageRoot,
    protectedDb: input.protectedDb,
    protectedDirs: input.protectedDirs,
    generation: input.generation,
    baselineCheckpoint: sessionScope ? input.findBaselineCheckpoint() : null,
    latestCheckpoint: sessionScope ? input.findLatestCheckpoint() : null,
    assertBinding: input.assertBinding,
    signal: input.signal,
    deadlineAt: input.deadlineAt,
    findOverlappingDrafts: input.options?.findOverlappingDrafts,
    captureProtectiveCheckpoint: input.createProtectiveCheckpoint,
    beginOp: ({ protectiveCheckpointId, targets }) =>
      input.beginOp({ kind: 'hunk_reject', protectiveCheckpointId, targets }),
    completeOp: ({ opId, protectiveCheckpointId, ...sync }) =>
      input.completeHunkRejectOp({
        opId,
        sessionId: input.request.sessionId,
        filePath: sync.filePath,
        scopeKey: input.request.scopeKey,
        hunkKey: input.request.hunkKey,
        protectiveCheckpointId,
        onCommittedInTransaction: (tx, now) =>
          input.options?.onCommittedInTransaction?.(tx, now, sync) ?? {
            discardedCommentIds: [],
            reanchoredCommentCount: 0,
          },
      }) ?? { discardedCommentIds: [], reanchoredCommentCount: 0 },
    onDiskMutated: input.onDiskMutated,
  })
  return {
    value: outcome.result,
    shouldPrune: outcome.protectiveCheckpointId !== null,
    ...(outcome.protectiveCheckpointId
      ? { protectCheckpointIds: [outcome.protectiveCheckpointId] }
      : {}),
  }
}

export function executeHunkRejectWriteOp(params: {
  rawInput: WorkspaceHunkRejectInput
  nonGitReason: string
  storageRoot: string
  options?: (RejectHunkCommitOptions & { readonly workspaceBusy?: unknown }) | undefined
  requireAccessibleSession: (sessionId: string) => {
    project: { id: string; kind: string }
    effectiveCwd: string
    worktreeId: string | null
    generation: number
  }
  findBaselineCheckpoint: (
    sessionId: string,
    root: VerifiedGitRoot,
  ) => SessionCheckpointRecord | null
  findLatestCheckpoint: (sessionId: string, root: VerifiedGitRoot) => SessionCheckpointRecord | null
  hasOverlappingRecovery: (scopeRoot: string, rootDevice: string, rootInode: string) => boolean
  collectProtectedDirs: (scopeRoot: string) => ReadonlySet<string>
  createCheckpointLocked: (
    root: VerifiedGitRoot,
    input: {
      sessionId: string
      projectId: string
      runId: null
      kind: 'protective_restore'
      snapshot: SnapshotMetadata
      message: string
      signal: AbortSignal
    },
  ) => Promise<SessionCheckpointRecord>
  completeHunkRejectOp: Parameters<typeof runHunkRejectInWriteOp>[0]['completeHunkRejectOp']
  runWriteOperation: (spec: {
    sessionId: string
    projectId: string
    directoryPath: string
    workspaceGeneration: number
    workspaceBusy?: unknown
    execute: (ctx: {
      verifiedRoot: VerifiedGitRoot
      protectedDb: ProtectedLiveDbScope
      signal: AbortSignal
      deadlineAt: number
      onProtectiveCreated: () => void
      markDiskMutated: () => void
      beginOp: Parameters<typeof runHunkRejectInWriteOp>[0]['beginOp']
    }) => ReturnType<typeof runHunkRejectInWriteOp>
  }) => Promise<WorkspaceHunkRejectResult>
}): Promise<WorkspaceHunkRejectResult> {
  const { parsed, projectId, effectiveCwd, generation, assertBinding } = validateHunkRejectBinding(
    params.rawInput,
    params.requireAccessibleSession,
    params.nonGitReason,
    params.options?.remoteRestricted,
  )
  return params.runWriteOperation({
    sessionId: parsed.sessionId,
    projectId,
    directoryPath: effectiveCwd,
    workspaceGeneration: generation,
    workspaceBusy: params.options?.workspaceBusy,
    execute: (ctx) => {
      const root = ctx.verifiedRoot
      assertBinding()
      return runHunkRejectInWriteOp({
        request: parsed,
        generation,
        projectId,
        storageRoot: params.storageRoot,
        assertBinding,
        findBaselineCheckpoint: () => params.findBaselineCheckpoint(parsed.sessionId, root),
        findLatestCheckpoint: () => params.findLatestCheckpoint(parsed.sessionId, root),
        hasOverlappingRecovery: params.hasOverlappingRecovery(
          root.scopeRoot,
          root.rootDevice,
          root.rootInode,
        ),
        verifiedRoot: root,
        protectedDb: ctx.protectedDb,
        protectedDirs: params.collectProtectedDirs(root.scopeRoot),
        signal: ctx.signal,
        deadlineAt: ctx.deadlineAt,
        options: params.options,
        createProtectiveCheckpoint: async (snapshot) => {
          assertBinding()
          const cp = await params.createCheckpointLocked(root, {
            sessionId: parsed.sessionId,
            projectId,
            runId: null,
            kind: 'protective_restore',
            snapshot,
            message: `Pact protective checkpoint before reject (${parsed.path})`,
            signal: ctx.signal,
          })
          ctx.onProtectiveCreated()
          return cp
        },
        beginOp: (opParams) => {
          assertBinding()
          return ctx.beginOp(opParams)
        },
        completeHunkRejectOp: params.completeHunkRejectOp,
        onDiskMutated: ctx.markDiskMutated,
      })
    },
  })
}

export function validateHunkRejectBinding(
  rawInput: WorkspaceHunkRejectInput,
  requireAccessibleSession: (sessionId: string) => {
    project: { id: string; kind: string }
    effectiveCwd: string
    worktreeId: string | null
    generation: number
  },
  nonGitReason: string,
  remoteRestricted = false,
): {
  parsed: WorkspaceHunkRejectInput
  projectId: string
  effectiveCwd: string
  generation: number
  assertBinding: () => void
} {
  const validated = workspaceHunkRejectInputSchema.safeParse(rawInput)
  if (!validated.success) {
    throw new WorkspaceChangeError('VALIDATION', 'Invalid hunk reject request.')
  }
  const parsed = validated.data
  const { project, effectiveCwd, worktreeId, generation } = requireAccessibleSession(
    parsed.sessionId,
  )
  if (project.kind !== 'git') {
    if (remoteRestricted) {
      const checked = validateRemoteWorkspaceRelativePath(parsed.path)
      if (!checked.ok) throw new WorkspaceChangeError('PERMISSION_DENIED', checked.reason)
    }
    throw new WorkspaceChangeError('VALIDATION', nonGitReason)
  }
  const projectId = project.id
  return {
    parsed,
    projectId,
    effectiveCwd,
    generation,
    assertBinding: () => {
      const current = requireAccessibleSession(parsed.sessionId)
      if (
        current.project.id !== projectId ||
        current.worktreeId !== worktreeId ||
        current.effectiveCwd !== effectiveCwd ||
        current.generation !== generation
      ) {
        throw new WorkspaceChangeError(
          'CONFLICT',
          'The Session workspace changed. Refresh the diff and try again.',
        )
      }
    },
  }
}
