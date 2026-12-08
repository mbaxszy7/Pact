import { constants as fsConstants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { ProjectCatalogRepository, SessionRepository } from '@pact/persistence'

import {
  MAX_PROJECT_IMAGE_BYTES,
  PROJECT_FILE_PREVIEW_TIMEOUT_MS,
  type ProjectImage,
  type ProjectImageMimeType,
  type ProjectImageReadInput,
  type RpcResult,
} from '@pact/contracts'

import {
  defaultResolveSessionWorkspaceRoot,
  type SessionWorkspaceRootResolver,
} from '../session-workspace/session-workspace-root'

const MAX_CONCURRENT_IMAGE_READS = 4

const EXTENSION_MIME: Readonly<Record<string, ProjectImageMimeType>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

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
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png'
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg'
  }
  if (
    buffer.length >= 6 &&
    buffer[0] === 0x47 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x38 &&
    (buffer[4] === 0x37 || buffer[4] === 0x39) &&
    buffer[5] === 0x61
  ) {
    return 'image/gif'
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp'
  }
  return undefined
}

export class ProjectImageReader {
  private activeCount = 0
  private disposed = false

  constructor(
    private readonly sessions: SessionRepository,
    private readonly projects: ProjectCatalogRepository,
    private readonly resolveSessionWorkspaceRoot: SessionWorkspaceRootResolver = defaultResolveSessionWorkspaceRoot,
  ) {}

  dispose(): void {
    this.disposed = true
  }

  async read(input: ProjectImageReadInput): Promise<RpcResult<ProjectImage>> {
    if (this.disposed || this.activeCount >= MAX_CONCURRENT_IMAGE_READS) {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Image preview is busy or closing. Try again.',
        },
      }
    }
    this.activeCount += 1
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), PROJECT_FILE_PREVIEW_TIMEOUT_MS)
    try {
      return await this.readContainedImage(input, controller.signal)
    } finally {
      clearTimeout(timer)
      this.activeCount -= 1
    }
  }

  private async readContainedImage(
    input: ProjectImageReadInput,
    signal: AbortSignal,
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
      const projectRoot = await realpath(effectiveCwd)
      signal.throwIfAborted()

      // Lexical containment check BEFORE touching the filesystem at requestedPath
      // so untrusted UNC/external paths can never trigger SMB/filesystem probes.
      const requestedPath = isAbsolute(localPath)
        ? resolve(localPath)
        : resolve(projectRoot, localPath)
      if (!isContainedRelativePath(relative(projectRoot, requestedPath))) {
        return {
          ok: false,
          error: {
            code: 'VALIDATION',
            message: 'Inline image previews must stay inside this workspace.',
          },
        }
      }

      const canonicalPath = await realpath(requestedPath)
      signal.throwIfAborted()

      const relativePath = relative(projectRoot, canonicalPath)
      if (!isContainedRelativePath(relativePath)) {
        return {
          ok: false,
          error: {
            code: 'VALIDATION',
            message: 'Inline image previews must stay inside this workspace.',
          },
        }
      }

      const ext = extname(canonicalPath).toLowerCase()
      const expectedMime = EXTENSION_MIME[ext]
      if (!expectedMime) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Unsupported inline image format.' },
        }
      }

      const openFlags =
        fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)
      const handle = await open(canonicalPath, openFlags)
      try {
        const stats = await handle.stat()
        signal.throwIfAborted()
        if (!stats.isFile()) {
          return {
            ok: false,
            error: { code: 'VALIDATION', message: 'This path is not a regular image file.' },
          }
        }
        if (stats.size <= 0 || stats.size > MAX_PROJECT_IMAGE_BYTES) {
          return {
            ok: false,
            error: { code: 'VALIDATION', message: 'Image exceeds the 4 MiB preview limit.' },
          }
        }
        const chunks: Buffer[] = []
        let total = 0
        while (total <= MAX_PROJECT_IMAGE_BYTES) {
          signal.throwIfAborted()
          const remaining = MAX_PROJECT_IMAGE_BYTES + 1 - total
          const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, remaining))
          // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded streaming read capped at MAX_PROJECT_IMAGE_BYTES + 1.
          const { bytesRead } = await handle.read(chunk, 0, chunk.length, total)
          if (bytesRead === 0) break
          chunks.push(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead))
          total += bytesRead
        }
        if (total <= 0 || total > MAX_PROJECT_IMAGE_BYTES) {
          return {
            ok: false,
            error: { code: 'VALIDATION', message: 'Image exceeds the 4 MiB preview limit.' },
          }
        }
        const imageBytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total)
        const detectedMime = detectRasterImageMime(imageBytes)
        if (!detectedMime || detectedMime !== expectedMime) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION',
              message: 'File contents do not match a supported image.',
            },
          }
        }
        const normalizedRelative = sep === '\\' ? relativePath.split('\\').join('/') : relativePath
        return {
          ok: true,
          value: {
            sessionId: input.sessionId,
            relativePath: normalizedRelative,
            mimeType: detectedMime,
            byteLength: total,
            dataUrl: `data:${detectedMime};base64,${imageBytes.toString('base64')}`,
          },
        }
      } finally {
        await handle.close()
      }
    } catch {
      if (signal.aborted) {
        return {
          ok: false,
          error: { code: 'TIMEOUT', message: 'Image preview timed out.' },
        }
      }
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Could not read this workspace image.' },
      }
    }
  }
}
