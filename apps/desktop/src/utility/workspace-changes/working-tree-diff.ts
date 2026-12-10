import {
  workingTreeDiffPageSchema,
  type WorkingTreeDiffPage,
  type WorkspaceChangeFilePreview,
  type WorkspaceFileChange,
} from '@pact/contracts'
import { paginateWorkspaceFileList, type PersistedWorkspaceFileChange } from '@pact/persistence'

import {
  captureTreeSnapshot,
  diffTrees,
  GitObjectMissingError,
  readBlobPreview,
  resolveHeadSubtreeOid,
  unavailableFilePreview,
  validateRemoteScopedRelativePath,
  type ProtectedLiveDbScope,
  type VerifiedGitRoot,
} from './git-checkpoint-store'
import { workspaceGitBuffer } from './workspace-git'
import { WorkspaceChangeError } from './workspace-restore-engine'

/** Canonical Git empty tree OIDs used when diffing an unborn repository with zero commits. */
const GIT_EMPTY_TREE_OID_SHA1 = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const GIT_EMPTY_TREE_OID_SHA256 = '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321'

function stripBlobOids(entry: PersistedWorkspaceFileChange): WorkspaceFileChange {
  const { beforeBlobOid: _before, afterBlobOid: _after, ...publicFile } = entry
  return publicFile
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

async function resolveHeadTreeOid(
  topLevel: string,
  headCommitOid: string | null,
  repoPrefix: string,
  liveTreeOid: string,
  signal: AbortSignal,
  knownHeadSubtreeOid?: string | null,
): Promise<string> {
  const subtreeOid =
    knownHeadSubtreeOid !== undefined
      ? knownHeadSubtreeOid
      : await resolveHeadSubtreeOid(topLevel, headCommitOid, repoPrefix, signal)
  if (subtreeOid === null) {
    return liveTreeOid.length === 64 ? GIT_EMPTY_TREE_OID_SHA256 : GIT_EMPTY_TREE_OID_SHA1
  }
  return subtreeOid
}

export async function readWorkingTreeDiffPage(input: {
  sessionId: string
  verifiedRoot: VerifiedGitRoot
  storageRoot: string
  protectedDb: ProtectedLiveDbScope
  afterPath?: string | undefined
  ignoreWhitespace?: boolean | undefined
  signal: AbortSignal
}): Promise<WorkingTreeDiffPage> {
  const { sessionId, verifiedRoot, storageRoot, protectedDb, afterPath, ignoreWhitespace, signal } =
    input
  const [branchName, live] = await Promise.all([
    resolveCurrentBranchName(verifiedRoot.topLevel, signal),
    captureTreeSnapshot(verifiedRoot.scopeRoot, storageRoot, signal, {
      topLevel: verifiedRoot.topLevel,
      repoPrefix: verifiedRoot.repoPrefix,
      gitDir: verifiedRoot.gitDir,
      gitCommonDir: verifiedRoot.gitCommonDir,
      gitObjectsDir: verifiedRoot.gitObjectsDir,
      protectedLiveDbScope: protectedDb,
      ephemeralPreview: true,
    }),
  ])
  try {
    let headTreeOid: string
    let diff: Awaited<ReturnType<typeof diffTrees>>
    try {
      headTreeOid = await resolveHeadTreeOid(
        verifiedRoot.topLevel,
        live.headCommitOid,
        verifiedRoot.repoPrefix,
        live.treeOid,
        signal,
        live.headSubtreeOid,
      )
      diff = await diffTrees(verifiedRoot.topLevel, headTreeOid, live.treeOid, signal, {
        ...(ignoreWhitespace !== undefined ? { ignoreWhitespace } : {}),
        postSkippedPaths: live.skippedPaths,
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

    const publicFiles = diff.files.map(stripBlobOids)
    const additions = publicFiles.reduce((sum, file) => sum + (file.additions ?? 0), 0)
    const deletions = publicFiles.reduce((sum, file) => sum + (file.deletions ?? 0), 0)
    const unavailableReason = diff.truncated
      ? 'Uncommitted diff exceeded 256 files; inspect full changes in Git.'
      : live.incomplete
        ? 'Working tree skipped >256 oversized files; inspect full changes in Git.'
        : null
    const base = {
      sessionId,
      gitSupported: true,
      branchName,
      headCommitOid: live.headCommitOid,
      fileCount: publicFiles.length,
      additions,
      deletions,
      unavailableReason,
    }
    const paged = paginateWorkspaceFileList(publicFiles, afterPath, (files, nextPath) => ({
      ...base,
      files,
      nextPath,
    }))
    return workingTreeDiffPageSchema.parse({ ...base, ...paged })
  } finally {
    await live.cleanup()
  }
}

export async function readWorkingTreeDiffFilePreview(input: {
  sessionId: string
  safePath: string
  side: 'before' | 'after'
  verifiedRoot: VerifiedGitRoot
  storageRoot: string
  protectedDb: ProtectedLiveDbScope
  signal: AbortSignal
  remoteRestricted?: boolean | undefined
}): Promise<WorkspaceChangeFilePreview> {
  const {
    sessionId,
    safePath,
    side,
    verifiedRoot,
    storageRoot,
    protectedDb,
    signal,
    remoteRestricted,
  } = input
  const live = await captureTreeSnapshot(verifiedRoot.scopeRoot, storageRoot, signal, {
    topLevel: verifiedRoot.topLevel,
    repoPrefix: verifiedRoot.repoPrefix,
    gitDir: verifiedRoot.gitDir,
    gitCommonDir: verifiedRoot.gitCommonDir,
    gitObjectsDir: verifiedRoot.gitObjectsDir,
    protectedLiveDbScope: protectedDb,
    ephemeralPreview: true,
  })
  try {
    let diff: Awaited<ReturnType<typeof diffTrees>>
    try {
      const headTreeOid = await resolveHeadTreeOid(
        verifiedRoot.topLevel,
        live.headCommitOid,
        verifiedRoot.repoPrefix,
        live.treeOid,
        signal,
        live.headSubtreeOid,
      )
      diff = await diffTrees(verifiedRoot.topLevel, headTreeOid, live.treeOid, signal, {
        postSkippedPaths: live.skippedPaths,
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
      if (side === 'before' && match.previousPath) {
        const checkedPrev = validateRemoteScopedRelativePath(
          match.previousPath,
          verifiedRoot.repoPrefix,
        )
        if (!checkedPrev.ok) {
          throw new WorkspaceChangeError('PERMISSION_DENIED', checkedPrev.reason)
        }
      }
    }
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
    return await readBlobPreview({
      cwd: verifiedRoot.topLevel,
      scopeRoot: verifiedRoot.scopeRoot,
      changeSetId: sessionId,
      sessionId,
      relativePath: match.path,
      side,
      oid: side === 'before' ? match.beforeBlobOid : match.afterBlobOid,
      allowMissingAsEmpty:
        (side === 'before' && match.kind === 'added') ||
        (side === 'after' && match.kind === 'deleted'),
      knownBytes: side === 'before' ? match.before.bytes : match.after.bytes,
      updatedAt: new Date().toISOString(),
      signal,
      ...(live.objectEnv ? { objectEnv: live.objectEnv } : {}),
    })
  } finally {
    await live.cleanup()
  }
}
