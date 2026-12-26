import { realpath } from 'node:fs/promises'
import { basename, isAbsolute, resolve } from 'node:path'

import type { ProjectCatalogRepository, SessionRepository } from '@pact/persistence'

import {
  hasWindowsReservedDeviceSegment,
  isRemoteSensitivePath,
  isUncOrDevicePath,
  MAX_DIRECTORY_DEPTH,
  normalizeLocalMediaPath,
  PROJECT_FILE_PREVIEW_TIMEOUT_MS,
  PROJECT_IMAGE_PREVIEW_BYTES,
  PROJECT_IMAGE_STREAM_BYTES,
  validateRemoteWorkspaceRelativePath,
  type DirectoryFileOperationInput,
  type DirectoryFileOperationResult,
  type ProjectImageMimeType,
  type ProjectImageReadInput,
  type ProjectPreviewRootScope,
  type RpcResult,
  type UtilityProjectImage,
} from '@pact/contracts'

import {
  defaultResolveSessionWorkspaceRoot,
  type SessionWorkspaceRootResolver,
} from '../session-workspace/session-workspace-root'
import {
  formatCrossRootDisplayPath,
  matchPathAgainstSameProjectRoots,
  verifyCanonicalDirectory,
  type ProjectWorktreeRootDescriptor,
  type VerifiedProjectRoot,
} from './project-root-resolver'
import { parseRasterImageHeader } from './raster-image-header'
import {
  PreviewRoots,
  type PreviewRootOptions,
  type CitedExternalPathCheckResult,
} from './session-cited-external-paths'

const MAX_CONCURRENT_IMAGE_READS = 4
/** Remote images <= 256 KiB fit cleanly in a single encrypted RPC frame; larger images stream via `pact-media://` chunks. */
const REMOTE_PROJECT_IMAGE_INLINE_BYTES = 256 * 1024

export function detectRasterImageMime(buffer: Buffer): ProjectImageMimeType | undefined {
  return parseRasterImageHeader(buffer)?.mimeType
}

export interface ProjectImageReaderOptions extends PreviewRootOptions {
  readonly listProjectWorktreePaths?: ((projectId: string) => readonly string[]) | undefined
  readonly listProjectWorktrees?:
    | ((projectId: string) => readonly ProjectWorktreeRootDescriptor[])
    | undefined
  readonly isSessionCitedExternalPath?:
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
  readonly clearCitationCache?: (() => void) | undefined
}

export interface ProjectImageReadOptions {
  readonly remoteRestricted?: boolean | undefined
  readonly streamGrant?: boolean | undefined
}

interface ActiveImageRead {
  controller: AbortController
  promise: Promise<RpcResult<UtilityProjectImage>>
  requestId?: string | undefined
}

interface ResolvedImageAnchor {
  readonly rootPath: string
  readonly rootDevice: string
  readonly rootInode: string
  readonly directories: string[]
  readonly name: string
  readonly forbidSymlinks: boolean
  readonly isExternal: boolean
  readonly sourceKind: 'current' | 'main' | 'worktree' | 'external'
  readonly sourceWorktreeId?: string | undefined
  readonly matchedRoot?: VerifiedProjectRoot | undefined
  readonly displayRelativePath?: string | undefined
  readonly externalTargetPath?: string | undefined
}

export class ProjectImageReader {
  private readonly active = new Set<ActiveImageRead>()
  private disposed = false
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

  constructor(
    private readonly sessions: SessionRepository,
    private readonly projects: ProjectCatalogRepository,
    private readonly directoryOperation: (
      input: DirectoryFileOperationInput,
      signal: AbortSignal,
    ) => Promise<DirectoryFileOperationResult>,
    private readonly resolveSessionWorkspaceRoot: SessionWorkspaceRootResolver = defaultResolveSessionWorkspaceRoot,
    options?: ProjectImageReaderOptions,
  ) {
    this.listProjectWorktreePaths = options?.listProjectWorktreePaths
    this.listProjectWorktrees = options?.listProjectWorktrees
    this.previewRoots = new PreviewRoots(options)
    this.isSessionCitedExternalPath = options?.isSessionCitedExternalPath
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const current = [...this.active]
    for (const item of current) item.controller.abort()
    await Promise.all(current.map((item) => item.promise))
  }

  cancel(requestId: string): boolean {
    let cancelled = false
    for (const item of this.active) {
      if (item.requestId === requestId) {
        item.controller.abort()
        cancelled = true
      }
    }
    return cancelled
  }

  read(
    input: ProjectImageReadInput,
    options?: ProjectImageReadOptions,
  ): Promise<RpcResult<UtilityProjectImage>> {
    if (this.disposed || this.active.size >= MAX_CONCURRENT_IMAGE_READS) {
      return Promise.resolve({
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Image preview is busy or closing. Try again.',
        },
      })
    }
    const controller = new AbortController()
    const deadlineAt = Date.now() + PROJECT_FILE_PREVIEW_TIMEOUT_MS
    const timer = setTimeout(() => controller.abort(), PROJECT_FILE_PREVIEW_TIMEOUT_MS)
    const entry: ActiveImageRead = {
      controller,
      requestId: input.requestId,
      promise: Promise.resolve({
        ok: false,
        error: { code: 'INTERNAL', message: 'Could not read this image.' },
      }),
    }
    const remoteRestricted = options?.remoteRestricted === true
    const streamGrant = options?.streamGrant === true
    const promise = this.readAuthorizedImage(
      input,
      controller.signal,
      deadlineAt,
      remoteRestricted,
      streamGrant,
    ).finally(() => {
      clearTimeout(timer)
      this.active.delete(entry)
    })
    entry.promise = promise
    this.active.add(entry)
    return promise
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

  private async resolveImageAnchor(
    sessionId: string,
    localPath: string,
    currentRoot: VerifiedProjectRoot,
    projectDirectoryPath: string,
    worktrees: readonly ProjectWorktreeRootDescriptor[],
    rootScope: ProjectPreviewRootScope | undefined,
    remoteRestricted: boolean,
    signal: AbortSignal,
    deadlineAt: number,
  ): Promise<
    | { ok: true; anchor: ResolvedImageAnchor }
    | {
        ok: false
        code: 'VALIDATION' | 'PERMISSION_DENIED' | 'TIMEOUT' | 'RUNTIME_UNAVAILABLE'
        message: string
      }
  > {
    // 1. Match lexically against current Session effectiveCwd and same-Project sibling roots
    //    (main repo + non-removed worktrees) WITHOUT probing unmatched external paths on disk.
    const sameProjectMatch = await matchPathAgainstSameProjectRoots({
      localPath,
      currentRoot,
      projectDirectoryPath,
      worktrees,
      ...(rootScope ? { rootScope } : {}),
      signal,
    })
    signal.throwIfAborted()
    if (sameProjectMatch) {
      if (remoteRestricted) {
        const checked = validateRemoteWorkspaceRelativePath(sameProjectMatch.rootRelativePath)
        if (!checked.ok) {
          return { ok: false, code: 'PERMISSION_DENIED', message: checked.reason }
        }
      }
      const parts = sameProjectMatch.rootRelativePath.split('/').filter(Boolean)
      const name = parts.pop()
      if (!name || parts.length > MAX_DIRECTORY_DEPTH) {
        return {
          ok: false,
          code: 'VALIDATION',
          message: 'Inline image previews must stay inside this workspace.',
        }
      }
      const isCurrent = sameProjectMatch.root.kind === 'current'
      return {
        ok: true,
        anchor: {
          rootPath: sameProjectMatch.root.rootPath,
          rootDevice: sameProjectMatch.root.dev,
          rootInode: sameProjectMatch.root.ino,
          directories: parts,
          name,
          forbidSymlinks: false,
          isExternal: !isCurrent,
          sourceKind: sameProjectMatch.root.kind,
          ...(sameProjectMatch.root.worktreeId
            ? { sourceWorktreeId: sameProjectMatch.root.worktreeId }
            : {}),
          matchedRoot: sameProjectMatch.root,
          displayRelativePath: sameProjectMatch.displayRelativePath,
        },
      }
    }

    if (remoteRestricted) {
      const resolvedCandidate = isAbsolute(localPath) ? resolve(localPath) : ''
      if (
        rootScope ||
        !resolvedCandidate ||
        isRemoteSensitivePath(localPath) ||
        this.previewRoots.isBlockedExternal(resolvedCandidate)
      ) {
        return {
          ok: false,
          code: 'PERMISSION_DENIED',
          message: 'This image is outside the current Project and cannot be previewed remotely.',
        }
      }
      const citationStatus =
        (await this.isSessionCitedExternalPath?.(sessionId, localPath, {
          literalPath: true,
          signal,
          deadlineAt,
        })) ?? 'not_cited'
      signal.throwIfAborted()
      if (citationStatus === 'aborted') {
        return {
          ok: false,
          code: this.disposed ? 'RUNTIME_UNAVAILABLE' : 'TIMEOUT',
          message: this.disposed ? 'Image preview is closing.' : 'Image preview timed out.',
        }
      }
      if (citationStatus === 'timed_out' || Date.now() >= deadlineAt) {
        return {
          ok: false,
          code: 'TIMEOUT',
          message: 'Image preview timed out.',
        }
      }
      if (citationStatus !== 'cited') {
        return {
          ok: false,
          code: 'PERMISSION_DENIED',
          message: 'This image is outside the current Project and cannot be previewed remotely.',
        }
      }
    }

    if (!isAbsolute(localPath)) {
      return {
        ok: false,
        code: 'VALIDATION',
        message: 'Use an absolute path to preview an image outside this workspace.',
      }
    }

    const resolvedLocal = resolve(localPath)

    // 2. External local absolute path (TEMP, Desktop, other repos, etc.) — pre-check lexically
    //    then delegate realpath() + volume-root lstat() + post-realpath checks into the killable
    //    directory worker so slow mounts cannot exhaust Utility's 4 image preview slots.
    if (this.previewRoots.isBlockedExternal(resolvedLocal)) {
      return {
        ok: false,
        code: 'PERMISSION_DENIED',
        message: 'Pact internal files cannot be previewed.',
      }
    }

    const externalLeaf = basename(resolvedLocal)
    return {
      ok: true,
      anchor: {
        rootPath: currentRoot.rootPath,
        rootDevice: currentRoot.dev,
        rootInode: currentRoot.ino,
        directories: [],
        name:
          externalLeaf && externalLeaf !== '.' && externalLeaf !== '..' ? externalLeaf : 'external',
        forbidSymlinks: true,
        isExternal: true,
        sourceKind: 'external',
        externalTargetPath: resolvedLocal,
      },
    }
  }

  private async readAuthorizedImage(
    input: ProjectImageReadInput,
    signal: AbortSignal,
    deadlineAt: number,
    remoteRestricted: boolean,
    streamGrant: boolean,
  ): Promise<RpcResult<UtilityProjectImage>> {
    try {
      const rawTrimmed = input.path.trim()
      const isWin32 = process.platform === 'win32'
      if (isUncOrDevicePath(rawTrimmed)) {
        return {
          ok: false,
          error: {
            code: 'VALIDATION',
            message: 'Network share or system device paths cannot be previewed.',
          },
        }
      }
      if (isWin32 && hasWindowsReservedDeviceSegment(rawTrimmed)) {
        return {
          ok: false,
          error: {
            code: 'VALIDATION',
            message: 'System device paths cannot be previewed.',
          },
        }
      }
      const literalPath = input.literalPath === true
      const localPath = normalizeLocalMediaPath(input.path, {
        literalPath,
        allowFileUrl: !literalPath,
        allowSandboxUrl: !literalPath && !remoteRestricted,
        enforceWindowsReservedNames: isWin32,
      })
      if (!localPath) {
        return {
          ok: false,
          error: {
            code: 'VALIDATION',
            message: remoteRestricted
              ? 'Inline image previews must stay inside this workspace.'
              : 'This image path cannot be previewed.',
          },
        }
      }

      const session = this.sessions.find(input.sessionId)
      if (!session) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'This Session is unavailable.' },
        }
      }
      const project = this.projects.find(session.projectId)
      if (!project || project.archivedAt) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'This Project is unavailable.' },
        }
      }

      const resolvedWorkspace = this.resolveSessionWorkspaceRoot(session, project)
      const registeredDir = await verifyCanonicalDirectory(resolvedWorkspace.effectiveCwd, signal)
      if (!registeredDir) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'The workspace root is unavailable.' },
        }
      }
      const currentRoot: VerifiedProjectRoot = {
        kind: 'current',
        rootPath: registeredDir.rootPath,
        dev: registeredDir.dev,
        ino: registeredDir.ino,
        ...(resolvedWorkspace.worktreeId ? { worktreeId: resolvedWorkspace.worktreeId } : {}),
      }

      const needsWorktrees = isAbsolute(localPath) || input.rootScope?.kind === 'worktree'
      const resolvedAnchor = await this.resolveImageAnchor(
        input.sessionId,
        localPath,
        currentRoot,
        project.directoryPath,
        needsWorktrees ? this.getProjectWorktrees(project.id) : [],
        input.rootScope,
        remoteRestricted,
        signal,
        deadlineAt,
      )
      if (!resolvedAnchor.ok) {
        return {
          ok: false,
          error: { code: resolvedAnchor.code, message: resolvedAnchor.message },
        }
      }
      const { anchor } = resolvedAnchor
      const blockedRoots = anchor.externalTargetPath ? this.previewRoots.blocked : []
      const denied = (path: string) =>
        this.previewRoots.denies(path, Boolean(anchor.externalTargetPath), resolvedWorkspace, () =>
          this.getProjectWorktrees(project.id),
        )
      const deniedResult = {
        ok: false,
        error: { code: 'PERMISSION_DENIED', message: 'Pact internal files cannot be previewed.' },
      } as const
      if (
        blockedRoots.length > 16 ||
        denied(
          anchor.externalTargetPath ?? resolve(anchor.rootPath, ...anchor.directories, anchor.name),
        )
      )
        return deniedResult
      const externalWorkerFields = anchor.externalTargetPath
        ? {
            externalTargetPath: anchor.externalTargetPath,
            ...(blockedRoots.length > 0 ? { blockedExternalRoots: blockedRoots } : {}),
            ...(remoteRestricted ? { remoteRestricted: true } : {}),
          }
        : {}

      // The worker reports the traversed directory. Expand Windows short aliases before granting a stream.
      const deniedResolved = async (path: string) => {
        if (denied(path)) return true
        if (process.platform !== 'win32' || !anchor.matchedRoot || !path.includes('~')) return false
        const canonical = await realpath(path).catch(() => undefined)
        return !canonical || signal.aborted || Date.now() >= deadlineAt || denied(canonical)
      }
      const buildInspectedResult = async (
        inspected: Extract<DirectoryFileOperationResult, { ok: true }>,
        metadataOnly: boolean,
      ): Promise<RpcResult<UtilityProjectImage>> => {
        if (
          !inspected.existed ||
          !inspected.imageInspect ||
          !inspected.device ||
          !inspected.inode
        ) {
          return {
            ok: false,
            error: { code: 'VALIDATION', message: 'Could not read this image.' },
          }
        }
        const meta = inspected.imageInspect
        if (await deniedResolved(meta.canonicalPath)) return deniedResult
        if (remoteRestricted) {
          if (anchor.matchedRoot) {
            const checked = validateRemoteWorkspaceRelativePath(meta.relativePath)
            if (!checked.ok) {
              return {
                ok: false,
                error: { code: 'PERMISSION_DENIED', message: checked.reason },
              }
            }
          } else if (
            isRemoteSensitivePath(meta.canonicalPath) ||
            this.previewRoots.isBlockedExternal(meta.canonicalPath)
          ) {
            return {
              ok: false,
              error: {
                code: 'PERMISSION_DENIED',
                message: 'Access to sensitive or system paths is blocked remotely.',
              },
            }
          }
        }
        const statVersion = `${inspected.bytes}:${meta.mtimeNs}:${meta.ctimeNs}`
        const revision = `${inspected.device}:${inspected.inode}:${statVersion}`
        const displayPath = anchor.matchedRoot
          ? formatCrossRootDisplayPath(anchor.matchedRoot, meta.relativePath)
          : remoteRestricted
            ? basename(meta.canonicalPath)
            : meta.canonicalPath
        return {
          ok: true,
          value: {
            sessionId: input.sessionId,
            relativePath: displayPath,
            ...(remoteRestricted ? {} : { absolutePath: meta.canonicalPath }),
            ...(anchor.isExternal ? { isExternal: true } : {}),
            sourceKind: anchor.sourceKind,
            ...(anchor.sourceWorktreeId ? { sourceWorktreeId: anchor.sourceWorktreeId } : {}),
            ...(anchor.matchedRoot ? { sourceRelativePath: meta.relativePath } : {}),
            mimeType: meta.mimeType,
            width: meta.width,
            height: meta.height,
            byteLength: inspected.bytes,
            revision,
            statVersion,
            ...(metadataOnly
              ? { metadataOnly: true as const }
              : {
                  streamGrantMeta: {
                    canonicalPath: meta.canonicalPath,
                    device: inspected.device,
                    inode: inspected.inode,
                    byteLength: inspected.bytes,
                    mtimeNs: meta.mtimeNs,
                    ctimeNs: meta.ctimeNs,
                    mimeType: meta.mimeType,
                  },
                }),
          },
        }
      }

      const inspectForStreamOrMetadata = async (
        metadataOnly: boolean,
      ): Promise<RpcResult<UtilityProjectImage>> => {
        const inspected = await this.directoryOperation(
          {
            operation: 'imageInspect',
            rootPath: anchor.rootPath,
            rootDevice: anchor.rootDevice,
            rootInode: anchor.rootInode,
            directories: anchor.directories,
            name: anchor.name,
            deadlineAt,
            maxBytes: PROJECT_IMAGE_STREAM_BYTES,
            ...(anchor.forbidSymlinks ? { forbidSymlinks: true } : {}),
            ...externalWorkerFields,
          },
          signal,
        )
        if (signal.aborted || this.disposed || Date.now() >= deadlineAt) {
          return {
            ok: false,
            error: {
              code: this.disposed ? 'RUNTIME_UNAVAILABLE' : 'TIMEOUT',
              message: this.disposed ? 'Image preview is closing.' : 'Image preview timed out.',
            },
          }
        }
        if (!inspected.ok) {
          if (inspected.code === 'CANCELLED') {
            return {
              ok: false,
              error: {
                code: this.disposed ? 'RUNTIME_UNAVAILABLE' : 'TIMEOUT',
                message: this.disposed ? 'Image preview is closing.' : 'Image preview timed out.',
              },
            }
          }
          return {
            ok: false,
            error: {
              code:
                inspected.code === 'PERMISSION_DENIED'
                  ? 'PERMISSION_DENIED'
                  : inspected.code === 'UNSUPPORTED' ||
                      inspected.code === 'TOO_LARGE' ||
                      inspected.code === 'PATH_CHANGED'
                    ? 'VALIDATION'
                    : 'INTERNAL',
              message: inspected.message,
            },
          }
        }
        return await buildInspectedResult(inspected, metadataOnly)
      }

      // Lightweight freshness check (`metadataOnly: true`): 0 Base64, 0 stream grant, 1 Worker.
      if (input.metadataOnly === true) {
        return await inspectForStreamOrMetadata(true)
      }

      // Local streams go straight to `imageInspect` (0-32 MiB zero-base64 streaming).
      if (!remoteRestricted && streamGrant) {
        return await inspectForStreamOrMetadata(false)
      }

      // Remote (with `streamGrant: true`) uses a SINGLE Worker with `fallbackToInspect: true`:
      // <=256 KiB returns a single-frame inline `imagePreview`, 256 KiB-32 MiB inspects on the
      // SAME open handle for paced 256 KiB `pact-media://` chunk streaming, and >32 MiB / pixel
      // bombs fail immediately with ZERO second Worker spawn!
      const read = await this.directoryOperation(
        {
          operation: 'imagePreview',
          rootPath: anchor.rootPath,
          rootDevice: anchor.rootDevice,
          rootInode: anchor.rootInode,
          directories: anchor.directories,
          name: anchor.name,
          deadlineAt,
          maxBytes:
            remoteRestricted && streamGrant
              ? REMOTE_PROJECT_IMAGE_INLINE_BYTES
              : PROJECT_IMAGE_PREVIEW_BYTES,
          ...(anchor.forbidSymlinks ? { forbidSymlinks: true } : {}),
          ...(remoteRestricted && streamGrant ? { fallbackToInspect: true } : {}),
          ...externalWorkerFields,
        },
        signal,
      )
      if (signal.aborted || this.disposed || Date.now() >= deadlineAt) {
        return {
          ok: false,
          error: {
            code: this.disposed ? 'RUNTIME_UNAVAILABLE' : 'TIMEOUT',
            message: this.disposed ? 'Image preview is closing.' : 'Image preview timed out.',
          },
        }
      }
      if (!read.ok) {
        if (read.code === 'CANCELLED') {
          return {
            ok: false,
            error: {
              code: this.disposed ? 'RUNTIME_UNAVAILABLE' : 'TIMEOUT',
              message: this.disposed ? 'Image preview is closing.' : 'Image preview timed out.',
            },
          }
        }
        return {
          ok: false,
          error: {
            code:
              read.code === 'PERMISSION_DENIED'
                ? 'PERMISSION_DENIED'
                : read.code === 'UNSUPPORTED' ||
                    read.code === 'TOO_LARGE' ||
                    read.code === 'PATH_CHANGED'
                  ? 'VALIDATION'
                  : 'INTERNAL',
            message: read.message,
          },
        }
      }
      if (read.imageInspect) {
        return await buildInspectedResult(read, false)
      }
      if (!read.existed || !read.imagePreview) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Could not read this workspace image.' },
        }
      }
      const { relativePath, mimeType, width, height, dataBase64, mtimeNs, ctimeNs } =
        read.imagePreview
      const contentRevision = read.hash ? `sha256:${read.hash}` : undefined
      const statVersion = mtimeNs && ctimeNs ? `${read.bytes}:${mtimeNs}:${ctimeNs}` : undefined
      const resolvedExternalPath = read.resolvedPath ?? anchor.externalTargetPath
      if (await deniedResolved(resolvedExternalPath ?? resolve(anchor.rootPath, relativePath)))
        return deniedResult
      const displayPath = anchor.matchedRoot
        ? formatCrossRootDisplayPath(anchor.matchedRoot, relativePath)
        : remoteRestricted
          ? basename(resolvedExternalPath ?? relativePath)
          : (resolvedExternalPath ??
            anchor.displayRelativePath ??
            resolve(anchor.rootPath, relativePath))
      if (remoteRestricted) {
        if (anchor.matchedRoot) {
          const checked = validateRemoteWorkspaceRelativePath(relativePath)
          if (!checked.ok) {
            return {
              ok: false,
              error: { code: 'PERMISSION_DENIED', message: checked.reason },
            }
          }
        } else if (
          isRemoteSensitivePath(resolvedExternalPath ?? relativePath) ||
          (resolvedExternalPath && this.previewRoots.isBlockedExternal(resolvedExternalPath))
        ) {
          return {
            ok: false,
            error: {
              code: 'PERMISSION_DENIED',
              message: 'Access to sensitive or system paths is blocked remotely.',
            },
          }
        }
        return {
          ok: true,
          value: {
            sessionId: input.sessionId,
            relativePath: displayPath,
            ...(anchor.isExternal ? { isExternal: true } : {}),
            sourceKind: anchor.sourceKind,
            ...(anchor.sourceWorktreeId ? { sourceWorktreeId: anchor.sourceWorktreeId } : {}),
            ...(anchor.matchedRoot ? { sourceRelativePath: relativePath } : {}),
            mimeType,
            width,
            height,
            byteLength: read.bytes,
            ...(contentRevision ? { revision: contentRevision } : {}),
            ...(statVersion ? { statVersion } : {}),
            dataUrl: `data:${mimeType};base64,${dataBase64}`,
          },
        }
      }
      const absolutePath = anchor.matchedRoot
        ? resolve(anchor.rootPath, relativePath)
        : (resolvedExternalPath ??
          anchor.displayRelativePath ??
          resolve(anchor.rootPath, relativePath))
      return {
        ok: true,
        value: {
          sessionId: input.sessionId,
          relativePath: displayPath,
          absolutePath,
          ...(anchor.isExternal ? { isExternal: true } : {}),
          sourceKind: anchor.sourceKind,
          ...(anchor.sourceWorktreeId ? { sourceWorktreeId: anchor.sourceWorktreeId } : {}),
          ...(anchor.matchedRoot ? { sourceRelativePath: relativePath } : {}),
          mimeType,
          width,
          height,
          byteLength: read.bytes,
          ...(contentRevision ? { revision: contentRevision } : {}),
          ...(statVersion ? { statVersion } : {}),
          dataUrl: `data:${mimeType};base64,${dataBase64}`,
        },
      }
    } catch {
      if (signal.aborted) {
        return {
          ok: false,
          error: {
            code: this.disposed ? 'RUNTIME_UNAVAILABLE' : 'TIMEOUT',
            message: this.disposed ? 'Image preview is closing.' : 'Image preview timed out.',
          },
        }
      }
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Could not read this workspace image.' },
      }
    }
  }
}
