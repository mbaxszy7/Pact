import { z } from 'zod'

export const PROJECT_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/bmp',
  'image/x-icon',
] as const

export const projectImageMimeTypeSchema = z.enum(PROJECT_IMAGE_MIME_TYPES)
export type ProjectImageMimeType = z.infer<typeof projectImageMimeTypeSchema>

export const SUPPORTED_RASTER_IMAGE_EXTENSIONS = [
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.avif',
  '.bmp',
  '.ico',
] as const

export const IMAGE_EXTENSION_TO_MIME: Readonly<Record<string, ProjectImageMimeType>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
}

const WINDOWS_RESERVED_DEVICE_SEGMENT_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/iu

const WINDOWS_DRIVE_PREFIX_RE = /^[a-z]:[\\/]/iu
const LEADING_SLASH_WINDOWS_DRIVE_RE = /^\/+(?=[a-z]:[\\/])/iu
const EXPLICIT_SCHEME_RE = /^[a-z][a-z\d+.-]*:/iu

export function isUncOrDevicePath(value: string): boolean {
  return /^(?:\\\\|\/\/|\\\?\?\\)/u.test(value)
}

export function hasWindowsReservedDeviceSegment(value: string): boolean {
  const segments = value.split(/[\\/]/u)
  for (const segment of segments) {
    if (!segment) continue
    if (WINDOWS_RESERVED_DEVICE_SEGMENT_RE.test(segment.trim())) return true
  }
  return false
}

function decodePathLenient(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function stripLeadingSlashBeforeWindowsDrive(value: string): string {
  return value.replace(LEADING_SLASH_WINDOWS_DRIVE_RE, '')
}

export interface NormalizeLocalMediaPathOptions {
  readonly allowFileUrl?: boolean | undefined
  readonly allowSandboxUrl?: boolean | undefined
  /**
   * When true, treats non-URL inputs as literal filesystem paths (preserving `#`, `?`, and `%`
   * characters without stripping URL query/fragment suffixes or percent-decoding).
   */
  readonly literalPath?: boolean | undefined
  /**
   * When true, rejects Windows reserved DOS device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`,
   * `LPT1`-`LPT9`) in any path segment. Paths with a Windows drive prefix (`C:\...`) always enforce
   * this check regardless of platform.
   */
  readonly enforceWindowsReservedNames?: boolean | undefined
}

function shouldRejectWindowsReservedSegment(
  pathValue: string,
  options?: NormalizeLocalMediaPathOptions,
): boolean {
  if (options?.enforceWindowsReservedNames === false) return false
  if (options?.enforceWindowsReservedNames === true || WINDOWS_DRIVE_PREFIX_RE.test(pathValue)) {
    return hasWindowsReservedDeviceSegment(pathValue)
  }
  return false
}

/**
 * Normalizes a local filesystem path, `file://` URL, or Codex `sandbox:/` URL
 * without touching the filesystem. Rejects remote schemes, UNC/SMB network shares,
 * Windows device namespaces, and Windows reserved device names fail-closed.
 */
export function normalizeLocalMediaPath(
  rawPath: string,
  options?: NormalizeLocalMediaPathOptions,
): string | undefined {
  const literalPath = options?.literalPath === true
  const allowFileUrl = options?.allowFileUrl ?? !literalPath
  const allowSandboxUrl = options?.allowSandboxUrl ?? !literalPath
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.includes('\0')) return undefined
  if (!literalPath && trimmed.startsWith('#')) return undefined
  if (isUncOrDevicePath(trimmed)) return undefined

  if (/^file:/iu.test(trimmed)) {
    if (!allowFileUrl) return undefined
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      return undefined
    }
    if (parsed.protocol !== 'file:') return undefined
    const host = parsed.hostname.toLowerCase()
    if (host !== '' && host !== 'localhost') return undefined
    let pathname: string
    try {
      pathname = decodeURIComponent(parsed.pathname)
    } catch {
      return undefined
    }
    pathname = stripLeadingSlashBeforeWindowsDrive(pathname)
    if (
      !pathname ||
      pathname.includes('\0') ||
      isUncOrDevicePath(pathname) ||
      shouldRejectWindowsReservedSegment(pathname, options)
    ) {
      return undefined
    }
    return pathname
  }

  if (/^sandbox:/iu.test(trimmed)) {
    if (!allowSandboxUrl) return undefined
    const rest = trimmed.slice('sandbox:'.length)
    // Allow `sandbox:/abs/path` and `sandbox:///abs/path`; reject `sandbox://remote-host/...`.
    if (/^\/\/[^/]/u.test(rest)) return undefined
    if (!rest.startsWith('/')) return undefined
    const withoutQuery = (rest.split(/[?#]/u)[0] ?? '').replace(/^\/{3,}/u, '/')
    if (!withoutQuery || withoutQuery === '/') return undefined
    let decoded: string
    try {
      decoded = decodeURIComponent(withoutQuery)
    } catch {
      return undefined
    }
    decoded = stripLeadingSlashBeforeWindowsDrive(decoded)
    if (
      !decoded ||
      decoded.includes('\0') ||
      isUncOrDevicePath(decoded) ||
      shouldRejectWindowsReservedSegment(decoded, options)
    ) {
      return undefined
    }
    return decoded
  }

  if (EXPLICIT_SCHEME_RE.test(trimmed) && !WINDOWS_DRIVE_PREFIX_RE.test(trimmed)) {
    return undefined
  }

  const candidate = literalPath
    ? stripLeadingSlashBeforeWindowsDrive(trimmed)
    : (() => {
        const withoutQuery = trimmed.split(/[?#]/u)[0] ?? ''
        return withoutQuery
          ? stripLeadingSlashBeforeWindowsDrive(decodePathLenient(withoutQuery))
          : ''
      })()
  if (
    !candidate ||
    candidate.includes('\0') ||
    isUncOrDevicePath(candidate) ||
    shouldRejectWindowsReservedSegment(candidate, options)
  ) {
    return undefined
  }
  return candidate
}

function lowerExtensionOf(normalizedPath: string): string {
  const leaf = normalizedPath.split(/[\\/]/u).at(-1) ?? ''
  const dot = leaf.lastIndexOf('.')
  if (dot <= 0) return ''
  return leaf.slice(dot).toLowerCase()
}

export function extensionMimeTypeForLocalImage(
  rawPath: string,
  options?: NormalizeLocalMediaPathOptions,
): ProjectImageMimeType | undefined {
  const normalized = normalizeLocalMediaPath(rawPath, options)
  if (!normalized) return undefined
  return IMAGE_EXTENSION_TO_MIME[lowerExtensionOf(normalized)]
}

export function isLocalRasterImagePath(
  rawPath: string,
  options?: NormalizeLocalMediaPathOptions,
): boolean {
  return extensionMimeTypeForLocalImage(rawPath, options) !== undefined
}

export function isLocalSvgImagePath(
  rawPath: string,
  options?: NormalizeLocalMediaPathOptions,
): boolean {
  const normalized = normalizeLocalMediaPath(rawPath, options)
  if (!normalized) return false
  return lowerExtensionOf(normalized) === '.svg'
}

export function isLocalImagePath(
  rawPath: string,
  options?: NormalizeLocalMediaPathOptions,
): boolean {
  return isLocalRasterImagePath(rawPath, options) || isLocalSvgImagePath(rawPath, options)
}

export function formatLocalImageBytes(byteLength: number): string {
  if (!Number.isFinite(byteLength) || byteLength < 0) return '0 B'
  if (byteLength < 1024) return `${Math.round(byteLength)} B`
  if (byteLength < 1024 * 1024) {
    const kb = byteLength / 1024
    return kb >= 100 ? `${Math.round(kb)} KB` : `${kb.toFixed(1).replace(/\.0$/u, '')} KB`
  }
  const mb = byteLength / (1024 * 1024)
  return `${mb.toFixed(1).replace(/\.0$/u, '')} MB`
}
