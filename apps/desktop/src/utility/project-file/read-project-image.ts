import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { ProjectCatalogRepository, SessionRepository } from '@pact/persistence'

import {
  MAX_DIRECTORY_DEPTH,
  PROJECT_FILE_PREVIEW_TIMEOUT_MS,
  validateRemoteWorkspaceRelativePath,
  type DirectoryFileOperationInput,
  type DirectoryFileOperationResult,
  type ProjectImage,
  type ProjectImageMimeType,
  type ProjectImageReadInput,
  type RpcResult,
} from '@pact/contracts'

import {
  defaultResolveSessionWorkspaceRoot,
  type SessionWorkspaceRootResolver,
} from '../session-workspace/session-workspace-root'
import { parseRasterImageHeader } from './raster-image-header'

const MAX_CONCURRENT_IMAGE_READS = 4

function isContainedRelativePath(rel: string): boolean {
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function normalizeRequestedImagePath(rawPath: string): string | undefined {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.includes('\0')) return undefined
  // Reject Windows UNC / network share paths before any filesystem call (prevents NTLMv2 leaks).
  if (/^(?:\\\\|\/\/)/u.test(trimmed)) return undefined

  if (/^file:/iu.test(trimmed)) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      return undefined
    }
    if (parsed.protocol !== 'file:') return undefined
    const host = parsed.hostname.toLowerCase()
    if (host !== '' && host !== 'localhost') return undefined
    try {
      let filePath = fileURLToPath(parsed)
      if (process.platform === 'win32') filePath = filePath.replace(/^\/(?=[a-z]:[\\/])/iu, '')
      if (!filePath || filePath.includes('\0') || /^(?:\\\\|\/\/)/u.test(filePath)) return undefined
      return filePath
    } catch {
      return undefined
    }
  }

  const withoutQuery = trimmed.split(/[?#]/u)[0] ?? ''
  if (!withoutQuery) return undefined
  let decoded: string
  try {
    decoded = decodeURIComponent(withoutQuery)
  } catch {
    return undefined
  }
  if (!decoded || decoded.includes('\0') || /^(?:\\\\|\/\/)/u.test(decoded)) return undefined
  if (process.platform === 'win32') decoded = decoded.replace(/^\/(?=[a-z]:[\\/])/iu, '')
  return decoded
}

export function detectRasterImageMime(buffer: Buffer): ProjectImageMimeType | undefined {
  return parseRasterImageHeader(buffer)?.mimeType
}

interface ActiveImageRead {
  controller: AbortController
  promise: Promise<RpcResult<ProjectImage>>
}

export class ProjectImageReader {
  private readonly active = new Set<ActiveImageRead>()
  private disposed = false

  constructor(
    private readonly sessions: SessionRepository,
    private readonly projects: ProjectCatalogRepository,
    private readonly directoryOperation: (
      input: DirectoryFileOperationInput,
      signal: AbortSignal,
    ) => Promise<DirectoryFileOperationResult>,
    private readonly resolveSessionWorkspaceRoot: SessionWorkspaceRootResolver = defaultResolveSessionWorkspaceRoot,
  ) {}

  async dispose(): Promise<void> {
    this.disposed = true
    const current = [...this.active]
    for (const item of current) item.controller.abort()
    await Promise.all(current.map((item) => item.promise))
  }

  read(
    input: ProjectImageReadInput,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<RpcResult<ProjectImage>> {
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
      promise: Promise.resolve({
        ok: false,
        error: { code: 'INTERNAL', message: 'Could not read this workspace image.' },
      }),
    }
    const promise = this.readContainedImage(
      input,
      controller.signal,
      deadlineAt,
      options?.remoteRestricted === true,
    ).finally(() => {
      clearTimeout(timer)
      this.active.delete(entry)
    })
    entry.promise = promise
    this.active.add(entry)
    return promise
  }

  private async readContainedImage(
    input: ProjectImageReadInput,
    signal: AbortSignal,
    deadlineAt: number,
    remoteRestricted: boolean,
  ): Promise<RpcResult<ProjectImage>> {
    try {
      const localPath = normalizeRequestedImagePath(input.path)
      if (!localPath) {
        return {
          ok: false,
          error: {
            code: 'VALIDATION',
            message: 'Inline image previews must stay inside this workspace.',
          },
        }
      }

      const session = this.sessions.find(input.sessionId)
      if (!session || session.status === 'archived') {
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

      const effectiveCwd = this.resolveSessionWorkspaceRoot(session, project).effectiveCwd
      const registeredRoot = resolve(effectiveCwd)
      const rootStat = await lstat(registeredRoot, { bigint: true })
      signal.throwIfAborted()
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'The workspace root is unavailable.' },
        }
      }
      // Registered effectiveCwd is canonical by SessionWorkspaceRootResolver contract:
      // fail closed if the workspace root or an ancestor drifted through a new symlink.
      const canonicalRoot = await realpath(registeredRoot)
      signal.throwIfAborted()
      if (canonicalRoot !== registeredRoot) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'The workspace root is unavailable.' },
        }
      }

      // Pure lexical containment check before dispatching to the anchored worker:
      // untrusted paths never trigger `realpath()` or filesystem/SMB probes in Utility.
      const resolvedLocal = isAbsolute(localPath)
        ? resolve(localPath)
        : resolve(registeredRoot, localPath)
      const lexicalRel = relative(registeredRoot, resolvedLocal)
      if (!isContainedRelativePath(lexicalRel)) {
        return {
          ok: false,
          error: {
            code: 'VALIDATION',
            message: 'Inline image previews must stay inside this workspace.',
          },
        }
      }

      const parts = lexicalRel.split(sep).filter(Boolean)
      const name = parts.pop()
      if (!name || parts.length > MAX_DIRECTORY_DEPTH) {
        return {
          ok: false,
          error: {
            code: 'VALIDATION',
            message: 'Inline image previews must stay inside this workspace.',
          },
        }
      }

      const read = await this.directoryOperation(
        {
          operation: 'imagePreview',
          rootPath: registeredRoot,
          rootDevice: rootStat.dev.toString(),
          rootInode: rootStat.ino.toString(),
          directories: parts,
          name,
          deadlineAt,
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
              read.code === 'UNSUPPORTED' ||
              read.code === 'TOO_LARGE' ||
              read.code === 'PATH_CHANGED'
                ? 'VALIDATION'
                : 'INTERNAL',
            message: read.message,
          },
        }
      }
      if (!read.existed || !read.imagePreview) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Could not read this workspace image.' },
        }
      }
      const { relativePath, mimeType, dataBase64 } = read.imagePreview
      if (remoteRestricted) {
        const checked = validateRemoteWorkspaceRelativePath(relativePath)
        if (!checked.ok) {
          return {
            ok: false,
            error: { code: 'PERMISSION_DENIED', message: checked.reason },
          }
        }
      }
      return {
        ok: true,
        value: {
          sessionId: input.sessionId,
          relativePath,
          mimeType,
          byteLength: read.bytes,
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
