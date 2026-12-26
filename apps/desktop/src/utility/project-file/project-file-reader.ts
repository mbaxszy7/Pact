import { lstat, readlink, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, parse, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import type {
  AnchoredComment,
  CommentSourceResolution,
  DirectoryFileOperationInput,
  DirectoryFileOperationResult,
  FileCommentAnchor,
  ProjectFile,
  ProjectFileReadInput,
  ProjectImageReadInput,
  RpcResult,
  UtilityProjectImage,
} from '@pact/contracts'

import {
  extractFileCommentQuote,
  hasWindowsReservedDeviceSegment,
  isRemoteSensitivePath,
  isUncOrDevicePath,
  normalizeLocalMediaPath,
  PROJECT_FILE_PREVIEW_BYTES,
  PROJECT_FILE_PREVIEW_TIMEOUT_MS,
  PROJECT_HTML_FILE_PREVIEW_BYTES,
  PROJECT_HTML_FILE_PREVIEW_JSON_BYTES,
  validateRemoteWorkspaceRelativePath,
} from '@pact/contracts'
import { ProjectCatalogRepository, SessionRepository } from '@pact/persistence'

import {
  defaultResolveSessionWorkspaceRoot,
  type SessionWorkspaceRootResolver,
} from '../session-workspace/session-workspace-root'
import {
  formatCrossRootDisplayPath,
  matchPathAgainstSameProjectRoots,
  isContainedRelativePath,
  verifyCanonicalDirectory,
  type ProjectWorktreeRootDescriptor,
  type VerifiedProjectRoot,
} from './project-root-resolver'
import {
  ProjectImageReader,
  type ProjectImageReaderOptions,
  type ProjectImageReadOptions,
} from './read-project-image'
import { PreviewRoots, type CitedExternalPathCheckResult } from './session-cited-external-paths'

const MAX_WORKSPACE_SYMLINK_HOPS = 8
const ZERO_CONTENT_HASH = '0'.repeat(64)

class ProjectFileError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'VALIDATION'
      | 'PERMISSION_DENIED'
      | 'TIMEOUT'
      | 'RUNTIME_UNAVAILABLE' = 'VALIDATION',
  ) {
    super(message)
  }
}

/**
 * Resolves a workspace-relative path step-by-step using `lstat` + `readlink` so an
 * external symlink inside the workspace is rejected BEFORE the kernel ever traverses
 * outside `projectRoot` (no `realpath` probe on external targets).
 */
async function resolveContainedWorkspacePath(
  projectRoot: string,
  rawPath: string,
  signal: AbortSignal,
): Promise<{ readonly canonicalPath: string; readonly relativePath: string }> {
  const initial = validateRemoteWorkspaceRelativePath(rawPath)
  if (!initial.ok) throw new ProjectFileError(initial.reason)

  const walk = async (
    cur: string,
    segments: readonly string[],
    index: number,
    hops: number,
  ): Promise<{ readonly canonicalPath: string; readonly relativePath: string }> => {
    if (index >= segments.length) {
      const finalCheck = validateRemoteWorkspaceRelativePath(segments.join('/'))
      if (!finalCheck.ok) throw new ProjectFileError(finalCheck.reason)
      return { canonicalPath: cur, relativePath: relative(projectRoot, cur) }
    }
    signal.throwIfAborted()
    const candidate = resolve(cur, segments[index]!)
    const stat = await lstat(candidate)
    if (stat.isSymbolicLink()) {
      if (hops >= MAX_WORKSPACE_SYMLINK_HOPS) {
        throw new ProjectFileError('Too many symbolic links while resolving workspace path.')
      }
      const linkTarget = await readlink(candidate)
      const resolvedTarget = resolve(dirname(candidate), linkTarget)
      const rest = segments.slice(index + 1)
      const combinedTarget = rest.length > 0 ? resolve(resolvedTarget, ...rest) : resolvedTarget
      const targetRel = relative(projectRoot, combinedTarget)
      if (
        targetRel === '' ||
        targetRel === '..' ||
        targetRel.startsWith(`..${sep}`) ||
        isAbsolute(targetRel)
      ) {
        throw new ProjectFileError('Access to files outside this Project is blocked remotely.')
      }
      const rechecked = validateRemoteWorkspaceRelativePath(targetRel.replaceAll(sep, '/'))
      if (!rechecked.ok) throw new ProjectFileError(rechecked.reason)
      return walk(projectRoot, rechecked.normalized.split('/'), 0, hops + 1)
    }
    return walk(candidate, segments, index + 1, hops)
  }

  return walk(projectRoot, initial.normalized.split('/'), 0, 0)
}

export class ProjectFileReader {
  private active:
    | {
        controller: AbortController
        promise: Promise<RpcResult<ProjectFile>>
        background: boolean
        requestId?: string | undefined
        readonly settledWaiters: Set<() => void>
      }
    | undefined
  private pendingForegroundWaiters = 0
  private pendingForegroundWaiter:
    | { readonly requestId?: string | undefined; readonly cancel: () => void }
    | undefined
  private readonly pendingWaiterCancels = new Set<() => void>()
  private disposed = false
  private readonly images: ProjectImageReader
  private readonly listProjectWorktreePaths: ((projectId: string) => readonly string[]) | undefined
  private readonly listProjectWorktrees:
    | ((projectId: string) => readonly ProjectWorktreeRootDescriptor[])
    | undefined
  private readonly previewRoots: PreviewRoots
  private readonly isSessionCitedExternalPath:
    | ((
        sessionId: string,
        localPath: string,
        options?: {
          readonly literalPath?: boolean | undefined
          readonly signal?: AbortSignal | undefined
          readonly deadlineAt?: number | undefined
        },
      ) => Promise<CitedExternalPathCheckResult> | CitedExternalPathCheckResult)
    | undefined
  private readonly clearCitationCache: (() => void) | undefined

  constructor(
    private readonly sessions: SessionRepository,
    private readonly projects: ProjectCatalogRepository,
    private readonly directoryOperation: (
      input: DirectoryFileOperationInput,
      signal: AbortSignal,
    ) => Promise<DirectoryFileOperationResult>,
    private readonly resolveSessionWorkspaceRoot: SessionWorkspaceRootResolver = defaultResolveSessionWorkspaceRoot,
    imageReaderOptions?: ProjectImageReaderOptions,
  ) {
    this.listProjectWorktreePaths = imageReaderOptions?.listProjectWorktreePaths
    this.listProjectWorktrees = imageReaderOptions?.listProjectWorktrees
    this.previewRoots = new PreviewRoots(imageReaderOptions)
    this.isSessionCitedExternalPath = imageReaderOptions?.isSessionCitedExternalPath
    this.clearCitationCache = imageReaderOptions?.clearCitationCache
    this.images = new ProjectImageReader(
      sessions,
      projects,
      directoryOperation,
      resolveSessionWorkspaceRoot,
      imageReaderOptions,
    )
  }

  private getProjectWorktrees(projectId: string): ProjectWorktreeRootDescriptor[] {
    if (this.listProjectWorktrees) {
      return [...this.listProjectWorktrees(projectId)]
    }
    return (this.listProjectWorktreePaths?.(projectId) ?? []).map((canonicalPath) => ({
      id: '',
      canonicalPath,
    }))
  }

  read(input: ProjectFileReadInput): Promise<RpcResult<ProjectFile>> {
    return this.readWithOptions(input, true)
  }

  readImage(
    input: ProjectImageReadInput,
    options?: ProjectImageReadOptions,
  ): Promise<RpcResult<UtilityProjectImage>> {
    return this.images.read(input, options)
  }

  cancel(requestId: string): boolean {
    let cancelled = false
    if (this.pendingForegroundWaiter?.requestId === requestId) {
      this.pendingForegroundWaiter.cancel()
      cancelled = true
    }
    if (this.active && this.active.requestId === requestId) {
      this.active.controller.abort()
      cancelled = true
    }
    if (this.images.cancel(requestId)) {
      cancelled = true
    }
    return cancelled
  }

  private awaitBackgroundDrain(
    activeEntry: { readonly settledWaiters: Set<() => void> },
    deadlineAt: number,
    requestId?: string,
  ): Promise<'drained' | 'timeout' | 'disposed' | 'cancelled'> {
    if (this.disposed) return Promise.resolve('disposed')
    const remaining = deadlineAt - Date.now()
    if (remaining <= 0) return Promise.resolve('timeout')
    return new Promise((resolveWait) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const onSettled = (): void => finish('drained')
      const onDispose = (): void => finish('disposed')
      const waiterEntry = {
        requestId,
        cancel: () => finish('cancelled'),
      }
      const cleanup = (): void => {
        if (timer) {
          clearTimeout(timer)
          timer = undefined
        }
        activeEntry.settledWaiters.delete(onSettled)
        this.pendingWaiterCancels.delete(onDispose)
        if (this.pendingForegroundWaiter === waiterEntry) {
          this.pendingForegroundWaiter = undefined
        }
      }
      const finish = (outcome: 'drained' | 'timeout' | 'disposed' | 'cancelled'): void => {
        if (settled) return
        settled = true
        cleanup()
        resolveWait(outcome)
      }
      this.pendingForegroundWaiter = waiterEntry
      activeEntry.settledWaiters.add(onSettled)
      this.pendingWaiterCancels.add(onDispose)
      timer = setTimeout(() => finish('timeout'), remaining)
      timer.unref?.()
    })
  }

  private async readWithOptions(
    input: ProjectFileReadInput,
    allowFileUrl: boolean,
  ): Promise<RpcResult<ProjectFile>> {
    const isBackground = input.backgroundCheck === true
    if (this.disposed) {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'File preview is busy or closing. Try again.',
        },
      }
    }
    // Reserve the slot strictly for any foreground request currently draining a preempted
    // background probe so a new background/concurrent read cannot sneak in between finally & resume.
    if (this.pendingForegroundWaiters > 0) {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'File preview is busy or closing. Try again.',
        },
      }
    }
    const deadlineAt = Date.now() + PROJECT_FILE_PREVIEW_TIMEOUT_MS
    if (this.active) {
      // Interactive user reads preempt a background disk-freshness probe cleanly within the
      // foreground request's single overall deadline; concurrent foreground reads fail fast.
      if (!isBackground && this.active.background && this.pendingForegroundWaiters === 0) {
        this.pendingForegroundWaiters += 1
        let drainOutcome: 'drained' | 'timeout' | 'disposed' | 'cancelled'
        try {
          const prev = this.active
          prev.controller.abort()
          drainOutcome = await this.awaitBackgroundDrain(prev, deadlineAt, input.requestId)
        } finally {
          this.pendingForegroundWaiters = Math.max(0, this.pendingForegroundWaiters - 1)
        }
        if (drainOutcome === 'disposed' || this.disposed) {
          return {
            ok: false,
            error: {
              code: 'RUNTIME_UNAVAILABLE',
              message: 'File preview is closing.',
            },
          }
        }
        if (drainOutcome === 'cancelled') {
          return {
            ok: false,
            error: {
              code: 'TIMEOUT',
              message: 'File preview was cancelled.',
            },
          }
        }
        if (drainOutcome === 'timeout') {
          return {
            ok: false,
            error: {
              code: 'TIMEOUT',
              message: 'File preview timed out.',
            },
          }
        }
        if (this.active) {
          return {
            ok: false,
            error: {
              code: 'RUNTIME_UNAVAILABLE',
              message: 'File preview is busy or closing. Try again.',
            },
          }
        }
      } else {
        return {
          ok: false,
          error: {
            code: 'RUNTIME_UNAVAILABLE',
            message: 'File preview is busy or closing. Try again.',
          },
        }
      }
    }
    const remainingMs = deadlineAt - Date.now()
    if (remainingMs <= 0) {
      return {
        ok: false,
        error: {
          code: 'TIMEOUT',
          message: 'File preview timed out.',
        },
      }
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), remainingMs)
    const entry = {
      controller,
      background: isBackground,
      requestId: input.requestId,
      settledWaiters: new Set<() => void>(),
      promise: Promise.resolve<RpcResult<ProjectFile>>({
        ok: false,
        error: { code: 'INTERNAL', message: 'Pact could not read this local file.' },
      }),
    }
    const promise = this.readFile(input, controller.signal, deadlineAt, allowFileUrl).finally(
      () => {
        clearTimeout(timer)
        if (this.active === entry) {
          this.active = undefined
        }
        const waiters = [...entry.settledWaiters]
        entry.settledWaiters.clear()
        for (const notify of waiters) notify()
      },
    )
    entry.promise = promise
    this.active = entry
    return promise
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const cancels = [...this.pendingWaiterCancels]
    this.pendingWaiterCancels.clear()
    for (const cancel of cancels) cancel()
    const active = this.active
    active?.controller.abort()
    try {
      await Promise.all([this.images.dispose(), active?.promise])
    } finally {
      this.clearCitationCache?.()
    }
  }

  private async readFile(
    input: ProjectFileReadInput,
    signal: AbortSignal,
    deadlineAt: number,
    allowFileUrl = true,
  ): Promise<RpcResult<ProjectFile>> {
    try {
      const session = this.sessions.find(input.sessionId)
      if (!session) {
        throw new ProjectFileError('This Session is unavailable.')
      }
      const project = this.projects.find(session.projectId)
      if (!project || project.archivedAt) {
        throw new ProjectFileError('This Project is unavailable.')
      }

      const resolvedWorkspace = this.resolveSessionWorkspaceRoot(session, project)
      const effectiveCwd = resolvedWorkspace.effectiveCwd
      let cachedWorktrees: ProjectWorktreeRootDescriptor[] | undefined
      const getWorktrees = (): readonly ProjectWorktreeRootDescriptor[] => {
        cachedWorktrees ??= this.getProjectWorktrees(project.id)
        return cachedWorktrees
      }

      if (!allowFileUrl) {
        if (/^(?:file:\/\/|sandbox:)/iu.test(input.path) || isAbsolute(input.path)) {
          throw new ProjectFileError('File Comments must refer to a file inside this Project.')
        }
      }
      if (
        isUncOrDevicePath(input.path) ||
        (process.platform === 'win32' && hasWindowsReservedDeviceSegment(input.path))
      ) {
        throw new ProjectFileError('Network share or system device paths cannot be previewed.')
      }
      const isSandboxUrl = /^sandbox:/iu.test(input.path)
      if (isSandboxUrl && input.workspaceOnly) {
        throw new ProjectFileError(
          'Sandbox file URLs are not permitted over remote control.',
          'PERMISSION_DENIED',
        )
      }
      const normalizedSandboxOrLocal =
        allowFileUrl && isSandboxUrl
          ? normalizeLocalMediaPath(input.path, {
              allowFileUrl: false,
              allowSandboxUrl: true,
              enforceWindowsReservedNames: process.platform === 'win32',
            })
          : undefined
      if (allowFileUrl && isSandboxUrl && !normalizedSandboxOrLocal) {
        throw new ProjectFileError('This sandbox file link is invalid.')
      }
      let localPath =
        normalizedSandboxOrLocal ??
        (allowFileUrl && /^file:\/\//iu.test(input.path) ? fileURLToPath(input.path) : input.path)
      if (process.platform === 'win32') localPath = localPath.replace(/^\/(?=[a-z]:[\\/])/iu, '')
      if (
        isUncOrDevicePath(localPath) ||
        (process.platform === 'win32' && hasWindowsReservedDeviceSegment(localPath))
      ) {
        throw new ProjectFileError('Network share or system device paths cannot be previewed.')
      }
      if (!allowFileUrl && isAbsolute(localPath)) {
        throw new ProjectFileError('File Comments must refer to a file inside this Project.')
      }

      let canonicalPath: string
      let relativePath: string
      let sourceKind: 'current' | 'main' | 'worktree' | 'external' = 'current'
      let sourceWorktreeId: string | undefined
      let sourceRelativePath: string | undefined
      let isExternal = false
      let forbidSymlinks = false
      let rootPath: string
      let rootDevice: string
      let rootInode: string

      let externalTargetPath: string | undefined
      let localProjectRootForRelative: string | undefined

      if (input.workspaceOnly) {
        const verifiedCurrent = await verifyCanonicalDirectory(effectiveCwd, signal)
        if (!verifiedCurrent) {
          throw new ProjectFileError('The workspace root is unavailable.')
        }
        const currentRoot: VerifiedProjectRoot = {
          kind: 'current',
          rootPath: verifiedCurrent.rootPath,
          dev: verifiedCurrent.dev,
          ino: verifiedCurrent.ino,
          ...(resolvedWorkspace.worktreeId ? { worktreeId: resolvedWorkspace.worktreeId } : {}),
        }
        const needsWorktrees = isAbsolute(localPath) || input.rootScope?.kind === 'worktree'
        const matched = await matchPathAgainstSameProjectRoots({
          localPath,
          currentRoot,
          projectDirectoryPath: project.directoryPath,
          worktrees: needsWorktrees ? getWorktrees() : [],
          ...(input.rootScope ? { rootScope: input.rootScope } : {}),
          signal,
        })
        signal.throwIfAborted()
        if (matched) {
          const checked = validateRemoteWorkspaceRelativePath(matched.rootRelativePath)
          if (!checked.ok) {
            throw new ProjectFileError(checked.reason, 'PERMISSION_DENIED')
          }
          const contained = await resolveContainedWorkspacePath(
            matched.root.rootPath,
            checked.normalized,
            signal,
          )
          canonicalPath =
            process.platform === 'win32'
              ? await realpath(contained.canonicalPath)
              : contained.canonicalPath
          if (!isContainedRelativePath(relative(matched.root.rootPath, canonicalPath)))
            throw new ProjectFileError(
              'Access to files outside this Project is blocked remotely.',
              'PERMISSION_DENIED',
            )
          const cleanRel =
            sep === '\\' ? contained.relativePath.split('\\').join('/') : contained.relativePath
          sourceKind = matched.root.kind
          sourceWorktreeId = matched.root.worktreeId
          sourceRelativePath = cleanRel
          isExternal = matched.root.kind !== 'current'
          relativePath =
            matched.root.kind === 'current'
              ? contained.relativePath
              : formatCrossRootDisplayPath(matched.root, cleanRel)
          rootPath = matched.root.rootPath
          rootDevice = matched.root.dev
          rootInode = matched.root.ino
        } else {
          // Host-authoritative session-cited external preview: zero disk probes if not cited in
          // Host SQLite assistant history, and hard-deny all sensitive & Pact internal paths.
          const resolvedLocal = isAbsolute(localPath) ? resolve(localPath) : ''
          if (
            !allowFileUrl ||
            input.rootScope ||
            !resolvedLocal ||
            isRemoteSensitivePath(localPath) ||
            this.previewRoots.isBlockedExternal(resolvedLocal)
          ) {
            throw new ProjectFileError(
              'This file is outside the current Project and cannot be previewed remotely.',
              'PERMISSION_DENIED',
            )
          }
          const citationStatus =
            (await this.isSessionCitedExternalPath?.(input.sessionId, localPath, {
              literalPath: true,
              signal,
              deadlineAt,
            })) ?? 'not_cited'
          signal.throwIfAborted()
          if (citationStatus === 'aborted') {
            throw new ProjectFileError(
              this.disposed ? 'File preview is closing.' : 'File preview timed out.',
              this.disposed ? 'RUNTIME_UNAVAILABLE' : 'TIMEOUT',
            )
          }
          if (citationStatus === 'timed_out' || Date.now() >= deadlineAt) {
            throw new ProjectFileError('File preview timed out.', 'TIMEOUT')
          }
          if (citationStatus !== 'cited') {
            throw new ProjectFileError(
              'This file is outside the current Project and cannot be previewed remotely.',
              'PERMISSION_DENIED',
            )
          }
          // Defer external realpath() + volume-root lstat() into the killable worker so slow
          // mounted filesystems never hang Utility's single preview slot.
          externalTargetPath = resolvedLocal
          canonicalPath = resolvedLocal
          rootPath = currentRoot.rootPath
          rootDevice = currentRoot.dev
          rootInode = currentRoot.ino
          sourceKind = 'external'
          isExternal = true
          forbidSymlinks = true
          relativePath = basename(resolvedLocal)
        }
      } else {
        const projectRoot = await realpath(effectiveCwd)
        signal.throwIfAborted()
        localProjectRootForRelative = projectRoot
        let baseDirForRelative = projectRoot
        let localRootScopeMatched: 'main' | 'worktree' | undefined
        let localRootScopeWorktreeId: string | undefined
        if (!isAbsolute(localPath) && input.rootScope && allowFileUrl) {
          if (input.rootScope.kind === 'main') {
            baseDirForRelative = await realpath(project.directoryPath)
            signal.throwIfAborted()
            localRootScopeMatched = 'main'
          } else {
            const requestedWorktreeId = input.rootScope.worktreeId
            const wt = getWorktrees().find((item) => item.id === requestedWorktreeId)
            if (!wt?.canonicalPath) {
              throw new ProjectFileError('The requested worktree is unavailable.')
            }
            baseDirForRelative = await realpath(wt.canonicalPath)
            signal.throwIfAborted()
            localRootScopeMatched = 'worktree'
            localRootScopeWorktreeId = wt.id
          }
        }
        const requestedPath = isAbsolute(localPath)
          ? localPath
          : resolve(baseDirForRelative, localPath)
        const currentStat = await lstat(projectRoot, { bigint: true })
        signal.throwIfAborted()
        const currentRoot: VerifiedProjectRoot = {
          kind: 'current',
          rootPath: projectRoot,
          dev: currentStat.dev.toString(),
          ino: currentStat.ino.toString(),
          ...(resolvedWorkspace.worktreeId ? { worktreeId: resolvedWorkspace.worktreeId } : {}),
        }
        const resolvedRequested = resolve(requestedPath)
        const resolvedEffectiveCwd = resolve(effectiveCwd)
        const isLexicallyContained = (root: string): boolean => {
          const r = relative(root, resolvedRequested)
          return Boolean(r) && r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r)
        }
        const lexicallyInsideProject =
          !isAbsolute(localPath) ||
          isLexicallyContained(projectRoot) ||
          isLexicallyContained(resolvedEffectiveCwd)
        const siblingMatchPre =
          !lexicallyInsideProject && allowFileUrl
            ? await matchPathAgainstSameProjectRoots({
                localPath: requestedPath,
                currentRoot,
                projectDirectoryPath: project.directoryPath,
                worktrees: getWorktrees(),
                signal,
              })
            : undefined

        if (!lexicallyInsideProject && !siblingMatchPre) {
          if (!allowFileUrl) {
            throw new ProjectFileError('File Comments must refer to a file inside this Project.')
          }
          const resolvedExternal = resolve(requestedPath)
          if (this.previewRoots.isBlockedExternal(resolvedExternal)) {
            throw new ProjectFileError(
              'Pact internal files cannot be previewed.',
              'PERMISSION_DENIED',
            )
          }
          // Defer external realpath() into the killable worker so slow mounts cannot hang Utility.
          externalTargetPath = resolvedExternal
          canonicalPath = resolvedExternal
          rootPath = currentRoot.rootPath
          rootDevice = currentRoot.dev
          rootInode = currentRoot.ino
          sourceKind = 'external'
          isExternal = true
          forbidSymlinks = true
          relativePath = relative(projectRoot, resolvedExternal)
        } else {
          canonicalPath = await realpath(requestedPath)
          signal.throwIfAborted()
          const rawRel = relative(projectRoot, canonicalPath)
          const outsideCurrent =
            rawRel === '..' || rawRel.startsWith(`..${sep}`) || isAbsolute(rawRel)
          if (!outsideCurrent) {
            sourceKind = 'current'
            relativePath = rawRel
            sourceRelativePath = sep === '\\' ? rawRel.split('\\').join('/') : rawRel
            isExternal = false
          } else {
            if (!allowFileUrl) {
              throw new ProjectFileError('File Comments must refer to a file inside this Project.')
            }
            if (!isAbsolute(localPath) && !localRootScopeMatched) {
              throw new ProjectFileError(
                'Use an absolute path to preview a file outside this Project.',
              )
            }
            if (localRootScopeMatched) {
              const relFromScopedRoot = relative(baseDirForRelative, canonicalPath)
              if (
                !relFromScopedRoot ||
                relFromScopedRoot === '..' ||
                relFromScopedRoot.startsWith(`..${sep}`) ||
                isAbsolute(relFromScopedRoot)
              ) {
                throw new ProjectFileError(
                  'Use an absolute path to preview a file outside this Project.',
                )
              }
            }
            isExternal = true
            const projectDirCanonical = await realpath(project.directoryPath).catch(
              () => project.directoryPath,
            )
            signal.throwIfAborted()
            const siblingMatch = await matchPathAgainstSameProjectRoots({
              localPath: canonicalPath,
              currentRoot,
              projectDirectoryPath: projectDirCanonical,
              worktrees: getWorktrees(),
              signal,
            })
            if (siblingMatch && siblingMatch.root.kind !== 'current') {
              sourceKind = siblingMatch.root.kind
              sourceWorktreeId = siblingMatch.root.worktreeId ?? localRootScopeWorktreeId
              sourceRelativePath = siblingMatch.rootRelativePath
              relativePath = siblingMatch.displayRelativePath
            } else {
              sourceKind = 'external'
              relativePath = rawRel
            }
          }
          rootPath = parse(canonicalPath).root
          const root = await lstat(rootPath, { bigint: true })
          signal.throwIfAborted()
          if (!root.isDirectory() || root.isSymbolicLink())
            throw new ProjectFileError('The file root is unavailable.')
          rootDevice = root.dev.toString()
          rootInode = root.ino.toString()
        }
      }

      const checkPreview = (path: string) => {
        if (
          this.previewRoots.denies(
            path,
            Boolean(externalTargetPath) || sourceKind === 'external',
            resolvedWorkspace,
            getWorktrees,
          )
        )
          throw new ProjectFileError(
            'Pact internal files cannot be previewed.',
            'PERMISSION_DENIED',
          )
      }
      checkPreview(canonicalPath)
      const blockedRoots = externalTargetPath ? this.previewRoots.blocked : []
      if (blockedRoots.length > 16)
        throw new ProjectFileError(
          'External preview cannot verify all managed roots.',
          'PERMISSION_DENIED',
        )
      const parts = externalTargetPath ? [] : relative(rootPath, canonicalPath).split(sep)
      const externalLeaf = externalTargetPath ? basename(externalTargetPath) : ''
      const name = externalTargetPath
        ? externalLeaf && externalLeaf !== '.' && externalLeaf !== '..'
          ? externalLeaf
          : 'external'
        : parts.pop()
      if (!name) throw new ProjectFileError('This link does not point to a file.')
      const allowBinaryFallback =
        Boolean(input.allowBinaryFallback) && allowFileUrl && input.lineStart === undefined
      const read = await this.directoryOperation(
        {
          operation: 'preview',
          rootPath,
          rootDevice,
          rootInode,
          directories: parts,
          name,
          deadlineAt,
          ...(forbidSymlinks ? { forbidSymlinks: true } : {}),
          ...(allowBinaryFallback ? { allowBinaryFallback: true } : {}),
          ...(externalTargetPath
            ? {
                externalTargetPath,
                ...(blockedRoots.length > 0 ? { blockedExternalRoots: blockedRoots } : {}),
                ...(input.workspaceOnly ? { remoteRestricted: true } : {}),
              }
            : {}),
        },
        signal,
      )
      signal.throwIfAborted()
      if (!read.ok) {
        if (read.code === 'PERMISSION_DENIED') {
          throw new ProjectFileError(read.message, 'PERMISSION_DENIED')
        }
        if (read.code === 'CANCELLED') {
          throw new ProjectFileError(
            this.disposed ? 'File preview is closing.' : 'File preview timed out.',
            this.disposed ? 'RUNTIME_UNAVAILABLE' : 'TIMEOUT',
          )
        }
        throw new ProjectFileError(read.message)
      }
      if (!read.existed) throw new ProjectFileError('Pact could not read this local file.')
      if (externalTargetPath && read.resolvedPath) {
        canonicalPath = read.resolvedPath
        relativePath = input.workspaceOnly
          ? basename(canonicalPath)
          : localProjectRootForRelative
            ? relative(localProjectRootForRelative, canonicalPath)
            : basename(canonicalPath)
      }

      checkPreview(read.resolvedPath ?? canonicalPath)
      if (read.binary) {
        return {
          ok: true,
          value: {
            sessionId: input.sessionId,
            relativePath,
            ...(input.workspaceOnly ? {} : { absolutePath: canonicalPath }),
            ...(isExternal ? { isExternal: true } : {}),
            sourceKind,
            ...(sourceWorktreeId ? { sourceWorktreeId } : {}),
            ...(sourceRelativePath ? { sourceRelativePath } : {}),
            binaryFallback: {
              byteLength: read.binary.byteLength,
              extension: read.binary.extension,
            },
            content: '',
            contentHash: ZERO_CONTENT_HASH,
            lineCount: 0,
            updatedAt: read.binary.updatedAt,
          },
        }
      }

      if (!read.preview || read.hash === null)
        throw new ProjectFileError('Pact could not read this local file.')
      const { content, updatedAt } = read.preview
      const isHtmlDocument = Boolean(read.preview.htmlDocument) && /\.html?$/iu.test(canonicalPath)
      const maxContentBytes = isHtmlDocument
        ? PROJECT_HTML_FILE_PREVIEW_BYTES
        : PROJECT_FILE_PREVIEW_BYTES
      if (Buffer.byteLength(content, 'utf8') > maxContentBytes) {
        throw new ProjectFileError('This file is too large to preview.')
      }

      const isBackgroundMetadataOnly = input.backgroundCheck === true
      const lineCount =
        isBackgroundMetadataOnly && input.lineStart === undefined
          ? 0
          : content
            ? content.replace(/\r\n?/gu, '\n').split('\n').length
            : 0
      if (input.lineStart && input.lineStart > lineCount) {
        throw new ProjectFileError('The linked line is outside this file.')
      }
      const lineEnd = input.lineStart ? (input.lineEnd ?? input.lineStart) : undefined
      if (lineEnd && lineEnd > lineCount) {
        throw new ProjectFileError('The linked line range is outside this file.')
      }

      const candidateAnchorPath =
        sourceRelativePath ?? (sep === '\\' ? relativePath.split('\\').join('/') : relativePath)
      const anchorPath =
        !isExternal &&
        sourceKind === 'current' &&
        candidateAnchorPath.length > 0 &&
        candidateAnchorPath.length <= 4096 &&
        !candidateAnchorPath.includes('\\')
          ? candidateAnchorPath
          : undefined

      const result: RpcResult<ProjectFile> = {
        ok: true,
        value: {
          sessionId: input.sessionId,
          relativePath,
          ...(anchorPath ? { anchorPath } : {}),
          ...(input.workspaceOnly ? {} : { absolutePath: canonicalPath }),
          ...(isExternal ? { isExternal: true } : {}),
          sourceKind,
          ...(sourceWorktreeId ? { sourceWorktreeId } : {}),
          ...(sourceRelativePath ? { sourceRelativePath } : {}),
          content: isBackgroundMetadataOnly ? '' : content,
          contentHash: read.hash,
          lineCount: isBackgroundMetadataOnly ? 0 : lineCount,
          updatedAt,
          ...(input.lineStart ? { lineStart: input.lineStart } : {}),
          ...(lineEnd ? { lineEnd } : {}),
        },
      }
      const maxSerializedBytes = isHtmlDocument
        ? PROJECT_HTML_FILE_PREVIEW_JSON_BYTES
        : PROJECT_FILE_PREVIEW_BYTES
      if (
        !isBackgroundMetadataOnly &&
        Buffer.byteLength(JSON.stringify(result), 'utf8') > maxSerializedBytes
      ) {
        throw new ProjectFileError('This file is too large to preview.')
      }
      return result
    } catch (error) {
      if (signal.aborted)
        return {
          ok: false,
          error: {
            code: this.disposed ? 'RUNTIME_UNAVAILABLE' : 'TIMEOUT',
            message: this.disposed ? 'File preview is closing.' : 'File preview timed out.',
          },
        }
      return {
        ok: false,
        error: {
          code: error instanceof ProjectFileError ? error.code : 'VALIDATION',
          message:
            error instanceof ProjectFileError
              ? error.message
              : 'Pact could not read this local file.',
        },
      }
    }
  }

  async validateCommentAnchor(sessionId: string, anchor: FileCommentAnchor): Promise<void> {
    const source = await this.readWithOptions({ sessionId, path: anchor.path }, false)
    if (!source.ok) throw new ProjectFileError(source.error.message)
    if (source.value.isExternal) {
      throw new ProjectFileError('File Comments must refer to a file inside this Project.')
    }
    if (source.value.contentHash !== anchor.contentHash) {
      throw new ProjectFileError('The file changed before this Comment could be saved.')
    }
    if (ProjectFileReader.quoteForRange(source.value.content, anchor) !== anchor.quote) {
      throw new ProjectFileError('The selected file range no longer matches its quoted text.')
    }
  }

  async resolveCommentSource(
    sessionId: string,
    comment: AnchoredComment,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<RpcResult<CommentSourceResolution>> {
    if (comment.anchor.type !== 'file') {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Comment is not attached to a file.' },
      }
    }
    const source = await this.readWithOptions(
      {
        sessionId,
        path: comment.anchor.path,
        ...(options?.remoteRestricted ? { workspaceOnly: true } : {}),
      },
      false,
    )
    if (!source.ok || source.value.isExternal) {
      return {
        ok: true,
        value: {
          status: 'outdated',
          commentId: comment.id,
          quote: comment.anchor.quote,
          reason: source.ok
            ? 'This Comment source is outside the current Project.'
            : source.error.message,
        },
      }
    }
    if (
      source.value.contentHash !== comment.anchor.contentHash ||
      ProjectFileReader.quoteForRange(source.value.content, comment.anchor) !== comment.anchor.quote
    ) {
      return {
        ok: true,
        value: {
          status: 'outdated',
          commentId: comment.id,
          quote: comment.anchor.quote,
          reason: 'This file no longer matches the version quoted by the Comment.',
        },
      }
    }
    return {
      ok: true,
      value: { status: 'resolved', commentId: comment.id, anchor: comment.anchor },
    }
  }

  private static quoteForRange(content: string, anchor: FileCommentAnchor): string | undefined {
    return extractFileCommentQuote(content, anchor)
  }
}
