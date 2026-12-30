import type { BigIntStats } from 'node:fs'

import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'

import {
  WORKSPACE_FILE_BYTES,
  WORKSPACE_PREVIEW_BYTES,
  gitOidSchema,
  workingTreeDiffPageSchema,
  workspaceChangeFilePreviewSchema,
  type WorkingTreeDiffPage,
  type WorkspaceChangeFilePreview,
} from '@pact/contracts'
import {
  compareUtf8Path,
  type PersistedWorkspaceFileChange,
  type SessionCheckpointRecord,
} from '@pact/persistence'

import {
  batchCheckObjectSizes,
  captureTreeSnapshot,
  diffTrees,
  GitObjectMissingError,
  GitRoundBudgetError,
  hasSymlinkAncestor,
  isEnoentOrEnotdir,
  isMissingGitObjectError,
  isProtectedLiveDbPath,
  parseNullDelimitedStrings,
  readBlobBytes,
  readBlobPreview,
  resolveHeadSubtreeOid,
  unavailableFilePreview,
  validateRemoteScopedRelativePath,
  type ProtectedLiveDbScope,
  type VerifiedGitRoot,
} from './git-checkpoint-store'
import {
  captureUncommittedTree,
  compareSingleUncommittedFile,
  fileSignature,
  readBoundedLiveRegularFile,
  readHeadPointer,
  type LiveTreeContext,
} from './git-uncommitted-tree'
import { stripBlobOids } from './workspace-checkpoint-ops'
import { workspaceGitBuffer } from './workspace-git'
import { WorkspaceChangeError } from './workspace-restore-engine'

export { readBoundedLiveRegularFile, type LiveTreeContext } from './git-uncommitted-tree'

export function skippedPathFingerprint(snapshot: {
  skippedPaths: readonly string[]
  skippedPathStats?: Readonly<Record<string, string>>
  incomplete: boolean
}) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        snapshot.incomplete,
        snapshot.skippedPathStats
          ? snapshot.skippedPaths
              .toSorted(compareUtf8Path)
              .map((path) => [path, snapshot.skippedPathStats?.[path]])
          : snapshot.skippedPaths.toSorted(),
      ]),
    )
    .digest('hex')
}

export function emptyWorkingTreeDiffPage(
  sessionId: string,
  options: {
    gitSupported: boolean
    branchName?: string | null
    headCommitOid?: string | null
    unavailableReason?: string | null
  },
): WorkingTreeDiffPage {
  return workingTreeDiffPageSchema.parse({
    sessionId,
    gitSupported: options.gitSupported,
    completeness: 'unavailable',
    branchName: options.branchName ?? null,
    headCommitOid: options.headCommitOid ?? null,
    fileCount: 0,
    additions: 0,
    deletions: 0,
    files: [],
    nextPath: null,
    unavailableReason: options.unavailableReason ?? null,
  })
}

async function resolveCurrentBranchName(cwd: string, signal: AbortSignal): Promise<string | null> {
  const result = await workspaceGitBuffer(
    ['symbolic-ref', '--quiet', '--short', 'HEAD'],
    cwd,
    signal,
    {
      allowNonZero: true,
      maxOutputBytes: 4 * 1024,
    },
  )
  if (result.code !== 0) return null
  const name = result.stdout.toString('utf8').trim()
  return name.length > 0 && name.length <= 256 ? name : null
}

export function captureLiveTree({
  initialHeadCommitOid,
  verifiedRoot,
  storageRoot,
  protectedDb,
  signal,
}: LiveTreeContext) {
  return captureTreeSnapshot(verifiedRoot.scopeRoot, storageRoot, signal, {
    ...(initialHeadCommitOid !== undefined ? { initialHeadCommitOid } : {}),
    topLevel: verifiedRoot.topLevel,
    repoPrefix: verifiedRoot.repoPrefix,
    gitDir: verifiedRoot.gitDir,
    gitCommonDir: verifiedRoot.gitCommonDir,
    gitObjectsDir: verifiedRoot.gitObjectsDir,
    protectedLiveDbScope: protectedDb,
    ephemeralPreview: true,
  })
}

/** Full bounded public metadata. WorkspaceDiffReader slices and validates each wire page. */
export async function captureWorkingTreeDiff(
  input: LiveTreeContext & {
    sessionId: string
    ignoreWhitespace?: boolean | undefined
    lookupPath?: string | undefined
  },
): Promise<WorkingTreeDiffPage & { lookupBasis?: string }> {
  const { sessionId, verifiedRoot, ignoreWhitespace, signal } = input
  const [branch, captured] = await Promise.allSettled([
    resolveCurrentBranchName(verifiedRoot.topLevel, signal),
    captureUncommittedTree(input),
  ])
  if (captured.status === 'rejected') throw captured.reason
  const live = captured.value
  try {
    let branchName: string | null
    if (live.retried) branchName = await resolveCurrentBranchName(verifiedRoot.topLevel, signal)
    else if (branch.status === 'rejected') throw branch.reason
    else branchName = branch.value
    let diff: Awaited<ReturnType<typeof diffTrees>>
    try {
      diff = await diffTrees(verifiedRoot.topLevel, live.headTreeOid, live.treeOid, signal, {
        lookupPath: input.lookupPath,
        ...(ignoreWhitespace !== undefined ? { ignoreWhitespace } : {}),
        postSkippedPaths: live.skippedPaths,
        postSkippedPathStats: live.skippedPathStats,
        enforceRoundBudget: true,
        ...(live.objectEnv ? { objectEnv: live.objectEnv } : {}),
      })
    } catch (error) {
      if (error instanceof GitObjectMissingError) {
        return emptyWorkingTreeDiffPage(sessionId, {
          gitSupported: true,
          branchName,
          headCommitOid: live.headCommitOid,
          unavailableReason: error.message,
        })
      }
      throw error
    }

    const project = (file: PersistedWorkspaceFileChange) => {
      const projected = stripBlobOids(file)
      const raw = live.rawOverrides.get(file.path)
      if (raw) projected.after = { ...projected.after, hash: raw.rawSha256, bytes: raw.rawBytes }
      const sourcePointer =
        file.kind === 'renamed' && file.previousPath
          ? live.headPointers.has(file.previousPath)
          : file.kind === 'deleted' && live.headPointers.has(file.path)
      if (raw?.isLfs || sourcePointer) {
        projected.additions = null
        projected.deletions = null
        if (
          sourcePointer ||
          raw?.materialized ||
          raw?.isBinaryPayload ||
          (raw?.hasHeadPointer && !raw.pointerEdit)
        ) {
          projected.reason ??= 'Git LFS file changes cannot be undone automatically.'
          projected.undoStrategy = 'unavailable'
          projected.beforeAvailable = false
          projected.afterAvailable = false
        }
      }
      if (live.absentWorktreeIgnoredPaths.has(file.path)) {
        projected.after = { ...projected.after, hash: null, bytes: 0 }
        projected.afterAvailable = false
      }
      if (live.worktreeIgnoredPaths.has(file.path)) {
        projected.undoStrategy = 'unavailable'
        projected.reason ??= 'Working tree file is excluded by Git index flags.'
      }
      return projected
    }
    const publicFiles = diff.files.map(project)
    const lookedUpFile = diff.lookedUpFile ? project(diff.lookedUpFile) : undefined
    const additions = publicFiles.reduce((sum, file) => sum + (file.additions ?? 0), 0)
    const deletions = publicFiles.reduce((sum, file) => sum + (file.deletions ?? 0), 0)
    const unavailableReason = diff.truncated
      ? 'Uncommitted diff exceeded 256 files; inspect full changes in Git.'
      : live.incomplete
        ? 'Working tree skipped >256 oversized files; inspect full changes in Git.'
        : null
    return {
      sessionId,
      gitSupported: true,
      branchName,
      headCommitOid: live.headCommitOid,
      fileCount: publicFiles.length,
      additions,
      deletions,
      unavailableReason,
      completeness: diff.truncated || live.incomplete ? 'truncated' : 'complete',
      ...(lookedUpFile ? { lookedUpFile } : {}),
      ...(diff.truncated
        ? {
            lookupBasis: `${live.headCommitOid}:${live.treeOid}:${skippedPathFingerprint(live)}:${live.conversionFingerprint}`,
          }
        : {}),
      files: publicFiles,
      nextPath: null,
    }
  } finally {
    await live.cleanup()
  }
}

interface SingleTreeEntry {
  readonly mode: string
  readonly type: string
  readonly oid: string
}

async function readSingleTreeEntry(
  topLevel: string,
  treeOid: string,
  safePath: string,
  signal: AbortSignal,
): Promise<SingleTreeEntry | undefined> {
  const validTree = gitOidSchema.parse(treeOid)
  let res: Awaited<ReturnType<typeof workspaceGitBuffer>>
  try {
    res = await workspaceGitBuffer(
      ['--literal-pathspecs', 'ls-tree', '-z', validTree, '--', safePath],
      topLevel,
      signal,
      { maxOutputBytes: 16 * 1024, priority: 'interactive' },
    )
  } catch (error) {
    if (isMissingGitObjectError(error)) {
      throw new GitObjectMissingError(
        'The Git tree objects for this historical snapshot are no longer present in the repository.',
      )
    }
    throw error
  }
  for (const token of parseNullDelimitedStrings(res.stdout)) {
    const tab = token.indexOf('\t')
    if (tab <= 0) continue
    const relPath = token.slice(tab + 1)
    if (relPath !== safePath) continue
    const [mode, type, oid] = token.slice(0, tab).split(' ')
    if (mode && type && oid) {
      return { mode, type, oid }
    }
  }
  return undefined
}

function buildAvailableDiskPreview(input: {
  changeSetId: string
  sessionId: string
  scopeRoot: string
  safePath: string
  side: 'before' | 'after'
  rawBytes: Buffer | null
  updatedAt: string
}): WorkspaceChangeFilePreview {
  const unavailable = (
    reason: Extract<WorkspaceChangeFilePreview, { status: 'unavailable' }>['reason'],
  ) =>
    unavailableFilePreview(input.changeSetId, input.sessionId, input.safePath, input.side, reason)
  const bytes = input.rawBytes ?? Buffer.alloc(0)
  if (bytes.byteLength > WORKSPACE_PREVIEW_BYTES) return unavailable('too_large')
  if (bytes.includes(0)) return unavailable('unsupported_encoding')
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return unavailable('unsupported_encoding')
  }
  const anchorPath =
    input.safePath.length > 0 && input.safePath.length <= 4096 && !input.safePath.includes('\\')
      ? input.safePath
      : undefined
  const candidate: WorkspaceChangeFilePreview = {
    status: 'available',
    changeSetId: input.changeSetId,
    side: input.side,
    file: {
      sessionId: input.sessionId,
      relativePath: input.safePath,
      ...(anchorPath ? { anchorPath } : {}),
      absolutePath: join(input.scopeRoot, input.safePath),
      content: text,
      contentHash: createHash('sha256').update(bytes).digest('hex'),
      lineCount: text.length === 0 ? 0 : text.split('\n').length,
      updatedAt: input.updatedAt,
    },
    patchCount: 0,
  }
  return new TextEncoder().encode(JSON.stringify(candidate)).byteLength > WORKSPACE_PREVIEW_BYTES
    ? unavailable('too_large')
    : workspaceChangeFilePreviewSchema.parse(candidate)
}

export async function isPathVisibleInGitWorktree(
  verifiedRoot: VerifiedGitRoot,
  safePath: string,
  signal: AbortSignal,
): Promise<boolean> {
  const listed = await workspaceGitBuffer(
    [
      '--literal-pathspecs',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.untrackedCache=false',
      'ls-files',
      '--cached',
      '--others',
      '--exclude-standard',
      '-z',
      '--',
      safePath,
    ],
    verifiedRoot.scopeRoot,
    signal,
    { maxOutputBytes: 16 * 1024, trustRoot: verifiedRoot.topLevel, priority: 'interactive' },
  )
  return parseNullDelimitedStrings(listed.stdout).includes(safePath)
}

/**
 * Serves raw single-file Session previews in O(1) without scanning the entire
 * repository with `captureTreeSnapshot`, falling back to `undefined` whenever Git rename (`-M`)
 * detection, symlink/submodule transitions, or incomplete checkpoint snapshots apply.
 */
async function tryFastWorkingTreeFilePreview(input: {
  changeSetId: string
  sessionId: string
  safePath: string
  side: 'before' | 'after'
  fromTreeOid: string | null
  preSkippedPaths: readonly string[]
  preIncomplete: boolean
  updatedAt: string
  unchangedErrorMessage: string
  verifiedRoot: VerifiedGitRoot
  protectedDb: ProtectedLiveDbScope
  signal: AbortSignal
  remoteRestricted?: boolean | undefined
}): Promise<WorkspaceChangeFilePreview | undefined> {
  const {
    changeSetId,
    sessionId,
    safePath,
    side,
    fromTreeOid,
    preSkippedPaths,
    preIncomplete,
    updatedAt,
    unchangedErrorMessage,
    verifiedRoot,
    protectedDb,
    signal,
    remoteRestricted,
  } = input

  if (preIncomplete || preSkippedPaths.includes(safePath)) return undefined
  if (remoteRestricted) {
    const checkedPath = validateRemoteScopedRelativePath(safePath, verifiedRoot.repoPrefix)
    if (!checkedPath.ok) {
      throw new WorkspaceChangeError('PERMISSION_DENIED', checkedPath.reason)
    }
  }

  let beforeEntry: SingleTreeEntry | undefined
  if (fromTreeOid !== null) {
    try {
      beforeEntry = await readSingleTreeEntry(verifiedRoot.topLevel, fromTreeOid, safePath, signal)
    } catch (error) {
      if (error instanceof GitObjectMissingError) {
        return unavailableFilePreview(changeSetId, sessionId, safePath, side, 'blob_missing')
      }
      throw error
    }
    if (
      beforeEntry &&
      (beforeEntry.type !== 'blob' ||
        (beforeEntry.mode !== '100644' && beforeEntry.mode !== '100755'))
    ) {
      return undefined
    }
  }

  const absPath = join(verifiedRoot.scopeRoot, safePath)
  let liveInfo: BigIntStats | null = null
  if (
    !isProtectedLiveDbPath(absPath, protectedDb) &&
    !(await hasSymlinkAncestor(verifiedRoot.scopeRoot, safePath, new Map()))
  ) {
    try {
      const info = await lstat(absPath, { bigint: true })
      if (!isProtectedLiveDbPath(absPath, protectedDb, info)) {
        if (!info.isFile()) return undefined
        liveInfo = info
      }
    } catch (error) {
      if (!isEnoentOrEnotdir(error)) throw error
    }
  }

  // Enforce `.gitignore` / `git rm --cached` parity with `captureTreeSnapshot`: a file remaining
  // on disk after `git rm --cached` + `.gitignore` is excluded from live snapshots (treated as deleted).
  if (liveInfo !== null) {
    const visibleInGit = await isPathVisibleInGitWorktree(verifiedRoot, safePath, signal)
    if (!visibleInGit) {
      if (!beforeEntry) {
        throw new WorkspaceChangeError('VALIDATION', unchangedErrorMessage)
      }
      liveInfo = null
    }
  }

  if (!beforeEntry && !liveInfo) {
    throw new WorkspaceChangeError('VALIDATION', unchangedErrorMessage)
  }

  if (beforeEntry && liveInfo) {
    if (process.platform === 'win32' && beforeEntry.mode === '100755') return undefined
    const beforeSize = (
      await batchCheckObjectSizes(verifiedRoot.topLevel, [beforeEntry.oid], signal)
    ).get(beforeEntry.oid)
    if (beforeSize === undefined) {
      return unavailableFilePreview(changeSetId, sessionId, safePath, side, 'blob_missing')
    }
    // Symmetric 64 MiB round/file cap matching `captureTreeSnapshot` + `diffTrees` (`skippedPaths`).
    if (liveInfo.size > BigInt(WORKSPACE_FILE_BYTES) || beforeSize > WORKSPACE_FILE_BYTES) {
      return unavailableFilePreview(changeSetId, sessionId, safePath, side, 'too_large')
    }
    const liveMode: '100644' | '100755' =
      process.platform !== 'win32' && (Number(liveInfo.mode) & 0o111) !== 0 ? '100755' : '100644'
    const liveSize = Number(liveInfo.size)
    if (liveMode === beforeEntry.mode && liveSize === beforeSize) {
      if (liveSize > WORKSPACE_PREVIEW_BYTES) return undefined
      const [before, live] = await Promise.allSettled([
        readBlobBytes(verifiedRoot.topLevel, beforeEntry.oid, signal, WORKSPACE_PREVIEW_BYTES),
        readBoundedLiveRegularFile(
          verifiedRoot.scopeRoot,
          safePath,
          absPath,
          liveInfo,
          protectedDb,
          WORKSPACE_PREVIEW_BYTES,
          signal,
        ),
      ])
      if (live.status === 'rejected') throw live.reason
      if (before.status === 'rejected') {
        if (before.reason instanceof GitObjectMissingError) {
          return unavailableFilePreview(changeSetId, sessionId, safePath, side, 'blob_missing')
        }
        throw before.reason
      }
      const beforeBytes = before.value
      const liveRead = live.value
      if (liveRead.kind === 'fallback') return undefined
      if (liveRead.kind === 'too_large') {
        return side === 'after'
          ? unavailableFilePreview(changeSetId, sessionId, safePath, 'after', 'too_large')
          : undefined
      }
      if (liveRead.bytes.equals(beforeBytes)) {
        throw new WorkspaceChangeError('VALIDATION', unchangedErrorMessage)
      }
      return buildAvailableDiskPreview({
        changeSetId,
        sessionId,
        scopeRoot: verifiedRoot.scopeRoot,
        safePath,
        side,
        rawBytes: side === 'before' ? beforeBytes : liveRead.bytes,
        updatedAt,
      })
    }
    if (side === 'before') {
      return await readBlobPreview({
        cwd: verifiedRoot.topLevel,
        scopeRoot: verifiedRoot.scopeRoot,
        changeSetId,
        sessionId,
        relativePath: safePath,
        side: 'before',
        oid: beforeEntry.oid,
        allowMissingAsEmpty: false,
        knownBytes: beforeSize,
        updatedAt,
        signal,
      })
    }
    if (liveSize > WORKSPACE_PREVIEW_BYTES) {
      return unavailableFilePreview(changeSetId, sessionId, safePath, 'after', 'too_large')
    }
    const liveRead = await readBoundedLiveRegularFile(
      verifiedRoot.scopeRoot,
      safePath,
      absPath,
      liveInfo,
      protectedDb,
      WORKSPACE_PREVIEW_BYTES,
      signal,
    )
    if (liveRead.kind === 'fallback') return undefined
    if (liveRead.kind === 'too_large') {
      return unavailableFilePreview(changeSetId, sessionId, safePath, 'after', 'too_large')
    }
    return buildAvailableDiskPreview({
      changeSetId,
      sessionId,
      scopeRoot: verifiedRoot.scopeRoot,
      safePath,
      side: 'after',
      rawBytes: liveRead.bytes,
      updatedAt,
    })
  }

  if (!beforeEntry && liveInfo) {
    if (liveInfo.size > BigInt(WORKSPACE_FILE_BYTES)) {
      return unavailableFilePreview(changeSetId, sessionId, safePath, side, 'too_large')
    }
    if (fromTreeOid === null) {
      if (side === 'before') {
        return buildAvailableDiskPreview({
          changeSetId,
          sessionId,
          scopeRoot: verifiedRoot.scopeRoot,
          safePath,
          side: 'before',
          rawBytes: null,
          updatedAt,
        })
      }
      if (liveInfo.size > BigInt(WORKSPACE_PREVIEW_BYTES)) {
        return unavailableFilePreview(changeSetId, sessionId, safePath, 'after', 'too_large')
      }
      const liveRead = await readBoundedLiveRegularFile(
        verifiedRoot.scopeRoot,
        safePath,
        absPath,
        liveInfo,
        protectedDb,
        WORKSPACE_PREVIEW_BYTES,
        signal,
      )
      if (liveRead.kind === 'fallback') return undefined
      if (liveRead.kind === 'too_large') {
        return unavailableFilePreview(changeSetId, sessionId, safePath, 'after', 'too_large')
      }
      return buildAvailableDiskPreview({
        changeSetId,
        sessionId,
        scopeRoot: verifiedRoot.scopeRoot,
        safePath,
        side: 'after',
        rawBytes: liveRead.bytes,
        updatedAt,
      })
    }
    if (side === 'after' && !remoteRestricted) {
      if (liveInfo.size > BigInt(WORKSPACE_PREVIEW_BYTES)) {
        return unavailableFilePreview(changeSetId, sessionId, safePath, 'after', 'too_large')
      }
      const liveRead = await readBoundedLiveRegularFile(
        verifiedRoot.scopeRoot,
        safePath,
        absPath,
        liveInfo,
        protectedDb,
        WORKSPACE_PREVIEW_BYTES,
        signal,
      )
      if (liveRead.kind === 'fallback') return undefined
      if (liveRead.kind === 'too_large') {
        return unavailableFilePreview(changeSetId, sessionId, safePath, 'after', 'too_large')
      }
      return buildAvailableDiskPreview({
        changeSetId,
        sessionId,
        scopeRoot: verifiedRoot.scopeRoot,
        safePath,
        side: 'after',
        rawBytes: liveRead.bytes,
        updatedAt,
      })
    }
    // `side === 'before'` (or `remoteRestricted`) requires `-M` rename detection against the live tree.
    return undefined
  }

  // `beforeEntry && !liveInfo`: tracked regular file deleted (or excluded via `git rm --cached` + `.gitignore`).
  // O(1) fast-path convention: direct queries on a deleted path serve deleted semantics without a
  // full-repo `-M` rename scan because UI callers address rename entries by destination `file.path`.
  const beforeSize = (
    await batchCheckObjectSizes(verifiedRoot.topLevel, [beforeEntry!.oid], signal)
  ).get(beforeEntry!.oid)
  if (beforeSize === undefined) {
    return unavailableFilePreview(changeSetId, sessionId, safePath, side, 'blob_missing')
  }
  if (beforeSize > WORKSPACE_FILE_BYTES) {
    return unavailableFilePreview(changeSetId, sessionId, safePath, side, 'too_large')
  }
  if (side === 'after') {
    return buildAvailableDiskPreview({
      changeSetId,
      sessionId,
      scopeRoot: verifiedRoot.scopeRoot,
      safePath,
      side: 'after',
      rawBytes: null,
      updatedAt,
    })
  }
  return await readBlobPreview({
    cwd: verifiedRoot.topLevel,
    scopeRoot: verifiedRoot.scopeRoot,
    changeSetId,
    sessionId,
    relativePath: safePath,
    side: 'before',
    oid: beforeEntry!.oid,
    allowMissingAsEmpty: false,
    knownBytes: beforeSize,
    updatedAt,
    signal,
  })
}

interface LivePreviewInput extends LiveTreeContext {
  sessionId: string
  safePath: string
  side: 'before' | 'after'
  remoteRestricted?: boolean | undefined
}

/** Never captures a tree. An undefined result requires a locked full diff. */
export async function tryFastLiveFilePreview(
  input: LivePreviewInput,
  baseline: SessionCheckpointRecord | undefined,
  headCommitOid: string | null,
): Promise<WorkspaceChangeFilePreview | undefined> {
  const { sessionId, safePath, side, verifiedRoot, signal } = input
  if (baseline) {
    return tryFastWorkingTreeFilePreview({
      ...input,
      changeSetId: baseline.id,
      fromTreeOid: baseline.treeOid,
      preSkippedPaths: baseline.skippedPaths,
      preIncomplete: baseline.incomplete,
      updatedAt: baseline.createdAt,
      unchangedErrorMessage: 'The requested file is not in this Session diff.',
    })
  }
  if (input.remoteRestricted) {
    const checked = validateRemoteScopedRelativePath(safePath, verifiedRoot.repoPrefix)
    if (!checked.ok) throw new WorkspaceChangeError('PERMISSION_DENIED', checked.reason)
  }
  try {
    const tree = await resolveHeadSubtreeOid(
      verifiedRoot.topLevel,
      headCommitOid,
      verifiedRoot.repoPrefix,
      signal,
    )
    const head = tree
      ? await readSingleTreeEntry(verifiedRoot.topLevel, tree, safePath, signal)
      : undefined
    if (head && (head.type !== 'blob' || (head.mode !== '100644' && head.mode !== '100755')))
      return undefined
    const result = await compareSingleUncommittedFile(input, safePath, head, headCommitOid)
    if (result.kind === 'unchanged')
      throw new WorkspaceChangeError(
        'VALIDATION',
        'The requested file has no uncommitted changes against HEAD.',
      )
    // Rename pairing requires the complete tree, including restricted source paths.
    if (tree && !head && (side === 'before' || input.remoteRestricted)) return undefined
    if (result.kind === 'unavailable_not_recorded')
      return unavailableFilePreview(sessionId, sessionId, safePath, side, 'not_recorded')
    if (result.kind === 'too_large')
      return unavailableFilePreview(sessionId, sessionId, safePath, side, 'too_large')
    if (result.kind !== 'changed') return undefined
    const updatedAt = new Date().toISOString()
    if (side === 'before' && head) {
      if (result.hidePointer)
        return unavailableFilePreview(sessionId, sessionId, safePath, side, 'unsupported_encoding')
      return await readBlobPreview({
        cwd: verifiedRoot.topLevel,
        scopeRoot: verifiedRoot.scopeRoot,
        changeSetId: sessionId,
        sessionId,
        relativePath: safePath,
        side,
        oid: head.oid,
        allowMissingAsEmpty: false,
        knownBytes: result.beforeSize,
        updatedAt,
        signal,
      })
    }
    return buildAvailableDiskPreview({
      ...input,
      scopeRoot: verifiedRoot.scopeRoot,
      changeSetId: sessionId,
      rawBytes: side === 'after' ? result.raw : null,
      updatedAt,
    })
  } catch (error) {
    if (error instanceof GitObjectMissingError)
      return unavailableFilePreview(sessionId, sessionId, safePath, side, 'blob_missing')
    if (error instanceof GitRoundBudgetError)
      return unavailableFilePreview(sessionId, sessionId, safePath, side, 'too_large')
    throw error
  }
}

export async function readWorkingTreeDiffFilePreview(
  input: LivePreviewInput,
): Promise<WorkspaceChangeFilePreview> {
  const { sessionId, safePath, side, verifiedRoot, signal, remoteRestricted } = input
  const live = await captureUncommittedTree(input)
  try {
    let diff: Awaited<ReturnType<typeof diffTrees>>
    try {
      diff = await diffTrees(verifiedRoot.topLevel, live.headTreeOid, live.treeOid, signal, {
        postSkippedPaths: live.skippedPaths,
        postSkippedPathStats: live.skippedPathStats,
        enforceRoundBudget: true,
        computeSha256: false,
        pathFilter: [safePath],
        ...(live.objectEnv ? { objectEnv: live.objectEnv } : {}),
      })
    } catch (error) {
      if (error instanceof GitObjectMissingError) {
        return unavailableFilePreview(sessionId, sessionId, safePath, side, 'blob_missing')
      }
      throw error
    }

    const match = diff.files.find((file) => file.path === safePath)
    if (!match) {
      throw new WorkspaceChangeError(
        'VALIDATION',
        'The requested file has no uncommitted changes against HEAD.',
      )
    }
    if (remoteRestricted) {
      const checkedPath = validateRemoteScopedRelativePath(match.path, verifiedRoot.repoPrefix)
      if (!checkedPath.ok) {
        throw new WorkspaceChangeError('PERMISSION_DENIED', checkedPath.reason)
      }
      if (match.previousPath) {
        const checkedPrev = validateRemoteScopedRelativePath(
          match.previousPath,
          verifiedRoot.repoPrefix,
        )
        if (!checkedPrev.ok) {
          throw new WorkspaceChangeError('PERMISSION_DENIED', checkedPrev.reason)
        }
      }
    }
    const updatedAt = new Date().toISOString()
    const diskPreview = (rawBytes: Buffer | null) =>
      buildAvailableDiskPreview({
        ...input,
        changeSetId: sessionId,
        scopeRoot: verifiedRoot.scopeRoot,
        rawBytes,
        updatedAt,
      })
    if (
      (side === 'after' && match.kind === 'deleted') ||
      (side === 'before' && match.kind === 'added')
    )
      return diskPreview(null)
    if (side === 'after' && live.absentWorktreeIgnoredPaths.has(match.path))
      return unavailableFilePreview(sessionId, sessionId, match.path, side, 'not_recorded')
    if (side === 'after' && match.afterBlobOid === null && live.incomplete) {
      return unavailableFilePreview(sessionId, sessionId, match.path, side, 'too_large')
    }
    if (match.reason !== null && !match.reason.includes('Binary')) {
      const reason = match.reason.includes('64 MiB')
        ? 'too_large'
        : match.reason.includes('no longer available')
          ? 'blob_missing'
          : 'not_recorded'
      return unavailableFilePreview(sessionId, sessionId, match.path, side, reason)
    }
    const raw = live.rawOverrides.get(match.path)
    if (side === 'after') {
      const abs = join(verifiedRoot.scopeRoot, match.path)
      const conflict = new WorkspaceChangeError(
        'CONFLICT',
        'The file changed during preview. Refresh the diff and try again.',
      )
      if (!raw || (await hasSymlinkAncestor(verifiedRoot.scopeRoot, match.path, new Map())))
        throw conflict
      const info = await lstat(abs, { bigint: true }).catch(() => null)
      if (!info || !info.isFile() || fileSignature(info) !== raw.signature) throw conflict
      const read = await readBoundedLiveRegularFile(
        verifiedRoot.scopeRoot,
        match.path,
        abs,
        info,
        input.protectedDb,
        WORKSPACE_PREVIEW_BYTES,
        signal,
      )
      if (read.kind === 'too_large')
        return unavailableFilePreview(sessionId, sessionId, match.path, side, 'too_large')
      if (
        read.kind !== 'ok' ||
        createHash('sha256').update(read.bytes).digest('hex') !== raw.rawSha256
      )
        throw conflict
      return diskPreview(read.bytes)
    }
    if (
      (match.kind === 'renamed' || !raw?.pointerEdit) &&
      match.beforeBlobOid &&
      (await readHeadPointer(
        verifiedRoot.topLevel,
        match.beforeBlobOid,
        signal,
        match.before.bytes,
      ))
    )
      return unavailableFilePreview(sessionId, sessionId, match.path, side, 'unsupported_encoding')
    return await readBlobPreview({
      cwd: verifiedRoot.topLevel,
      scopeRoot: verifiedRoot.scopeRoot,
      changeSetId: sessionId,
      sessionId,
      relativePath: match.path,
      side,
      oid: match.beforeBlobOid,
      allowMissingAsEmpty: false,
      knownBytes: match.before.bytes,
      updatedAt,
      signal,
    })
  } finally {
    await live.cleanup()
  }
}

export async function readSessionTreeDiffFilePreview(input: {
  baseline: SessionCheckpointRecord
  sessionId: string
  safePath: string
  side: 'before' | 'after'
  verifiedRoot: VerifiedGitRoot
  postTreeOid: string
  postSkippedPaths: readonly string[]
  postIncomplete: boolean
  signal: AbortSignal
  objectEnv?: Record<string, string> | undefined
  remoteRestricted?: boolean | undefined
}): Promise<WorkspaceChangeFilePreview> {
  const {
    baseline,
    sessionId,
    safePath,
    side,
    verifiedRoot,
    postTreeOid,
    postSkippedPaths,
    postIncomplete,
    signal,
    objectEnv,
    remoteRestricted,
  } = input
  let diff: Awaited<ReturnType<typeof diffTrees>>
  try {
    diff = await diffTrees(verifiedRoot.topLevel, baseline.treeOid, postTreeOid, signal, {
      preSkippedPaths: baseline.skippedPaths,
      postSkippedPaths,
      computeSha256: false,
      pathFilter: [safePath],
      ...(objectEnv ? { objectEnv } : {}),
    })
  } catch (error) {
    if (error instanceof GitObjectMissingError) {
      return unavailableFilePreview(baseline.id, sessionId, safePath, side, 'blob_missing')
    }
    throw error
  }
  const match = diff.files.find((file) => file.path === safePath)
  if (!match) {
    throw new WorkspaceChangeError('VALIDATION', 'The requested file is not in this Session diff.')
  }
  const sideUncertain =
    (side === 'before' && match.beforeBlobOid === null && baseline.incomplete) ||
    (side === 'after' && match.afterBlobOid === null && postIncomplete)
  if (sideUncertain) {
    return unavailableFilePreview(baseline.id, sessionId, match.path, side, 'too_large')
  }
  return await readDiffEntryPreview({
    cwd: verifiedRoot.topLevel,
    scopeRoot: verifiedRoot.scopeRoot,
    repoPrefix: verifiedRoot.repoPrefix,
    changeSetId: baseline.id,
    sessionId,
    entry: match,
    side,
    updatedAt: baseline.createdAt,
    signal,
    ...(objectEnv ? { objectEnv } : {}),
    ...(remoteRestricted ? { remoteRestricted: true } : {}),
  })
}

export async function readDiffEntryPreview(input: {
  cwd: string
  scopeRoot?: string
  repoPrefix?: string
  changeSetId: string
  sessionId: string
  entry: PersistedWorkspaceFileChange
  side: 'before' | 'after'
  updatedAt: string
  signal: AbortSignal
  objectEnv?: Record<string, string>
  remoteRestricted?: boolean | undefined
}): Promise<WorkspaceChangeFilePreview> {
  const {
    cwd,
    scopeRoot,
    repoPrefix,
    changeSetId,
    sessionId,
    entry,
    side,
    updatedAt,
    signal,
    objectEnv,
    remoteRestricted,
  } = input
  if (remoteRestricted) {
    const checkedPath = validateRemoteScopedRelativePath(entry.path, repoPrefix ?? '')
    if (!checkedPath.ok) throw new WorkspaceChangeError('PERMISSION_DENIED', checkedPath.reason)
    if (side === 'before' && entry.previousPath) {
      const checkedPrev = validateRemoteScopedRelativePath(entry.previousPath, repoPrefix ?? '')
      if (!checkedPrev.ok) throw new WorkspaceChangeError('PERMISSION_DENIED', checkedPrev.reason)
    }
  }
  if (entry.reason !== null && !entry.reason.includes('Binary')) {
    const reason = entry.reason.includes('64 MiB')
      ? 'too_large'
      : entry.reason.includes('no longer available')
        ? 'blob_missing'
        : 'not_recorded'
    return unavailableFilePreview(changeSetId, sessionId, entry.path, side, reason)
  }
  return await readBlobPreview({
    cwd,
    ...(scopeRoot ? { scopeRoot } : {}),
    changeSetId,
    sessionId,
    relativePath: entry.path,
    side,
    oid: side === 'before' ? entry.beforeBlobOid : entry.afterBlobOid,
    allowMissingAsEmpty:
      (side === 'before' && entry.kind === 'added') ||
      (side === 'after' && entry.kind === 'deleted'),
    knownBytes: side === 'before' ? entry.before.bytes : entry.after.bytes,
    updatedAt,
    signal,
    ...(objectEnv ? { objectEnv } : {}),
  })
}
