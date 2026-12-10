import { lstat, readlink, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, parse, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import type {
  AnchoredComment,
  CommentSourceResolution,
  DirectoryFileOperationInput,
  DirectoryFileOperationResult,
  FileCommentAnchor,
  ProjectFile,
  ProjectFileReadInput,
  ProjectImage,
  ProjectImageReadInput,
  RpcResult,
} from '@pact/contracts'

import {
  extractFileCommentQuote,
  PROJECT_FILE_PREVIEW_TIMEOUT_MS,
  validateRemoteWorkspaceRelativePath,
} from '@pact/contracts'
import { ProjectCatalogRepository, SessionRepository } from '@pact/persistence'

import {
  defaultResolveSessionWorkspaceRoot,
  type SessionWorkspaceRootResolver,
} from '../session-workspace/session-workspace-root'
import { ProjectImageReader } from './read-project-image'

const MAX_FILE_BYTES = 1024 * 1024
const MAX_WORKSPACE_SYMLINK_HOPS = 8

class ProjectFileError extends Error {}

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
    | { controller: AbortController; promise: Promise<RpcResult<ProjectFile>> }
    | undefined
  private disposed = false
  private readonly images: ProjectImageReader

  constructor(
    private readonly sessions: SessionRepository,
    private readonly projects: ProjectCatalogRepository,
    private readonly directoryOperation: (
      input: DirectoryFileOperationInput,
      signal: AbortSignal,
    ) => Promise<DirectoryFileOperationResult>,
    private readonly resolveSessionWorkspaceRoot: SessionWorkspaceRootResolver = defaultResolveSessionWorkspaceRoot,
  ) {
    this.images = new ProjectImageReader(
      sessions,
      projects,
      directoryOperation,
      resolveSessionWorkspaceRoot,
    )
  }

  read(input: ProjectFileReadInput): Promise<RpcResult<ProjectFile>> {
    return this.readWithOptions(input, !input.workspaceOnly)
  }

  readImage(
    input: ProjectImageReadInput,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<RpcResult<ProjectImage>> {
    return this.images.read(input, options)
  }

  private readWithOptions(
    input: ProjectFileReadInput,
    allowFileUrl: boolean,
  ): Promise<RpcResult<ProjectFile>> {
    if (this.disposed || this.active)
      return Promise.resolve({
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'File preview is busy or closing. Try again.',
        },
      })
    const controller = new AbortController()
    const deadlineAt = Date.now() + PROJECT_FILE_PREVIEW_TIMEOUT_MS
    const timer = setTimeout(() => controller.abort(), PROJECT_FILE_PREVIEW_TIMEOUT_MS)
    const promise = this.readFile(input, controller.signal, deadlineAt, allowFileUrl).finally(
      () => {
        clearTimeout(timer)
        this.active = undefined
      },
    )
    this.active = { controller, promise }
    return promise
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const active = this.active
    active?.controller.abort()
    await Promise.all([this.images.dispose(), active?.promise])
  }

  private async readFile(
    input: ProjectFileReadInput,
    signal: AbortSignal,
    deadlineAt: number,
    allowFileUrl = true,
  ): Promise<RpcResult<ProjectFile>> {
    try {
      const session = this.sessions.find(input.sessionId)
      if (!session || session.status === 'archived') {
        throw new ProjectFileError('This Session is unavailable.')
      }
      const project = this.projects.find(session.projectId)
      if (!project || project.archivedAt) {
        throw new ProjectFileError('This Project is unavailable.')
      }

      const effectiveCwd = this.resolveSessionWorkspaceRoot(session, project).effectiveCwd
      let projectRoot: string
      let workspaceRootStat: Awaited<ReturnType<typeof lstat>> | undefined
      if (input.workspaceOnly) {
        const registeredRoot = resolve(effectiveCwd)
        const rootStat = await lstat(registeredRoot, { bigint: true })
        signal.throwIfAborted()
        if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
          throw new ProjectFileError('The workspace root is unavailable.')
        }
        const canonicalRoot = await realpath(registeredRoot)
        signal.throwIfAborted()
        if (canonicalRoot !== registeredRoot) {
          throw new ProjectFileError('The workspace root is unavailable.')
        }
        projectRoot = registeredRoot
        workspaceRootStat = rootStat
      } else {
        projectRoot = await realpath(effectiveCwd)
        signal.throwIfAborted()
      }
      if (!allowFileUrl) {
        if (/^file:\/\//iu.test(input.path) || isAbsolute(input.path)) {
          throw new ProjectFileError('File Comments must refer to a file inside this Project.')
        }
      }
      let localPath =
        allowFileUrl && /^file:\/\//iu.test(input.path) ? fileURLToPath(input.path) : input.path
      if (process.platform === 'win32') localPath = localPath.replace(/^\/(?=[a-z]:[\\/])/iu, '')
      if (!allowFileUrl && isAbsolute(localPath)) {
        throw new ProjectFileError('File Comments must refer to a file inside this Project.')
      }
      let canonicalPath: string
      let relativePath: string
      if (input.workspaceOnly) {
        const contained = await resolveContainedWorkspacePath(projectRoot, localPath, signal)
        canonicalPath = contained.canonicalPath
        relativePath = contained.relativePath
      } else {
        const requestedPath = isAbsolute(localPath) ? localPath : resolve(projectRoot, localPath)
        canonicalPath = await realpath(requestedPath)
        signal.throwIfAborted()
        relativePath = relative(projectRoot, canonicalPath)
      }
      const isExternal =
        relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)
      if (isExternal) {
        if (!allowFileUrl) {
          throw new ProjectFileError('File Comments must refer to a file inside this Project.')
        }
        if (!isAbsolute(localPath)) {
          throw new ProjectFileError('Use an absolute path to preview a file outside this Project.')
        }
      }

      const rootPath = workspaceRootStat ? projectRoot : parse(canonicalPath).root
      const root = workspaceRootStat ?? (await lstat(rootPath, { bigint: true }))
      signal.throwIfAborted()
      if (!root.isDirectory() || root.isSymbolicLink())
        throw new ProjectFileError('The file root is unavailable.')
      const parts = relative(rootPath, canonicalPath).split(sep)
      const name = parts.pop()
      if (!name) throw new ProjectFileError('This link does not point to a file.')
      const read = await this.directoryOperation(
        {
          operation: 'preview',
          rootPath,
          rootDevice: root.dev.toString(),
          rootInode: root.ino.toString(),
          directories: parts,
          name,
          deadlineAt,
        },
        signal,
      )
      signal.throwIfAborted()
      if (!read.ok) throw new ProjectFileError(read.message)
      if (!read.existed || !read.preview || read.hash === null)
        throw new ProjectFileError('Pact could not read this local file.')
      const { content, updatedAt } = read.preview

      const lineCount = content ? content.replace(/\r\n?/gu, '\n').split('\n').length : 0
      if (input.lineStart && input.lineStart > lineCount) {
        throw new ProjectFileError('The linked line is outside this file.')
      }
      const lineEnd = input.lineStart ? (input.lineEnd ?? input.lineStart) : undefined
      if (lineEnd && lineEnd > lineCount) {
        throw new ProjectFileError('The linked line range is outside this file.')
      }

      const candidateAnchorPath = sep === '\\' ? relativePath.split('\\').join('/') : relativePath
      const anchorPath =
        !isExternal &&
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
          absolutePath: canonicalPath,
          ...(isExternal ? { isExternal: true } : {}),
          content,
          contentHash: read.hash,
          lineCount,
          updatedAt,
          ...(input.lineStart ? { lineStart: input.lineStart } : {}),
          ...(lineEnd ? { lineEnd } : {}),
        },
      }
      if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_FILE_BYTES) {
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
          code: 'VALIDATION',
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
