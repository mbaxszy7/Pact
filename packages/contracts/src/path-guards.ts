const WINDOWS_RESERVED_DEVICE_SEGMENT_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/iu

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

const SENSITIVE_BASENAME_PATTERNS = [
  /^\.env(?:rc|\..+)?$/iu,
  /^\.git-credentials$/iu,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/iu,
  /^credentials(?:\.json)?$/iu,
  /^auth\.json$/iu,
  /^\.npmrc$/iu,
  /^\.netrc$/iu,
  /^\.pypirc$/iu,
  /^\.dockercfg$/iu,
  /^shadow$/iu,
  /^master\.passwd$/iu,
  /^sudoers$/iu,
  /\.(?:pem|key|p12|pfx|jks|keystore)$/iu,
]

const SENSITIVE_PATH_PATTERNS = [
  /(?:^|\/)\.git\/(?:config|credentials|hooks(?:\/|$))/iu,
  /(?:^|\/)\.ssh(?:\/|$)/iu,
  /(?:^|\/)\.aws(?:\/|$)/iu,
  /(?:^|\/)\.gnupg(?:\/|$)/iu,
  /(?:^|\/)\.kube(?:\/|$)/iu,
  /(?:^|\/)\.docker(?:\/|$)/iu,
  /(?:^|\/)(?:private\/)?etc\/(?:passwd|shadow|master\.passwd|sudoers|ssh(?:\/|$)|ssl\/private(?:\/|$))/iu,
  /(?:^|\/)windows\/system32\/config(?:\/|$)/iu,
  /^proc\//iu,
  /^sys\//iu,
]

/**
 * Single-source-of-truth sensitive path check for both pre-audit and post-`realpath`
 * enforcement on Host (relative or absolute local paths).
 */
export function isRemoteSensitivePath(rawPath: string): boolean {
  const slashNormalized = rawPath.trim().replaceAll('\\', '/')
  if (!slashNormalized) return false
  const body = /^[A-Za-z]:\//u.test(slashNormalized)
    ? slashNormalized.slice(3)
    : slashNormalized.startsWith('/')
      ? slashNormalized.slice(1)
      : slashNormalized.replace(/^\.\//u, '')
  if (!body) return false
  if (SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(body))) return true
  const baseName = body.split('/').findLast(Boolean) ?? ''
  return SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(baseName))
}

/**
 * Lexically validates a remote workspace file path before it reaches Host `ProjectFileReader`.
 * Blocks absolute paths, URI schemes (`file:`), UNC paths, null bytes, `..` traversal,
 * and sensitive credential/key files (`.env*`, `.git/config`, `*.pem`, `id_ed25519`, etc.).
 */
export function validateRemoteWorkspaceRelativePath(
  rawPath: unknown,
):
  | { readonly ok: true; readonly normalized: string }
  | { readonly ok: false; readonly reason: string } {
  if (typeof rawPath !== 'string') {
    return { ok: false, reason: 'File path must be a relative workspace path string.' }
  }
  const trimmed = rawPath.trim()
  if (rawPath !== trimmed) return { ok: false, reason: 'Invalid workspace path.' }
  if (!trimmed || trimmed.length > 1024 || /[\0\r\n%?#]/u.test(trimmed)) {
    return {
      ok: false,
      reason: 'File path contains forbidden control, encoded, or query characters or is empty.',
    }
  }
  if (/^[a-z][a-z0-9+.-]*:/iu.test(trimmed)) {
    return {
      ok: false,
      reason: 'URI schemes and Windows drive paths are forbidden over remote control.',
    }
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || trimmed.startsWith('~')) {
    return {
      ok: false,
      reason: 'Absolute or home-relative paths are forbidden over remote control.',
    }
  }
  const slashNormalized = trimmed.replaceAll('\\', '/').replace(/^\.\//u, '')
  const segments = slashNormalized.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return {
      ok: false,
      reason: 'Path traversal and empty segments are forbidden over remote control.',
    }
  }
  if (SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(slashNormalized))) {
    return {
      ok: false,
      reason: 'Access to sensitive repository or credential paths is blocked remotely.',
    }
  }
  const baseName = segments.at(-1) ?? ''
  if (SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(baseName))) {
    return {
      ok: false,
      reason: 'Access to sensitive environment or key files is blocked remotely.',
    }
  }
  return { ok: true, normalized: slashNormalized }
}

const FORBIDDEN_ENCODED_PATH_SEQUENCE_RE = /%(?:00|0a|0d|2e|2f|5c)/iu

/**
 * Validates a remote read-only preview path (`project-file.read.request` / `project-image.read.request`).
 * Permits either a valid workspace-relative path OR a structurally safe local `file:///` / absolute path
 * that Host Utility must then match against the same Project's allowlisted roots (never probing unmatched
 * paths on disk). Always blocks UNC/device paths, home-relative paths, non-`file:` schemes, traversal,
 * encoded separator/dot tricks, query/fragment injection, and sensitive credential/key files.
 */
export function validateRemoteProjectPreviewPath(
  rawPath: unknown,
):
  | { readonly ok: true; readonly normalized: string }
  | { readonly ok: false; readonly reason: string } {
  if (typeof rawPath !== 'string') {
    return { ok: false, reason: 'File path must be a path string.' }
  }
  const trimmed = rawPath.trim()
  if (rawPath !== trimmed) return { ok: false, reason: 'Invalid workspace path.' }
  if (!trimmed || trimmed.length > 4096 || /[\0\r\n?#]/u.test(trimmed)) {
    return {
      ok: false,
      reason: 'File path contains forbidden control or query characters or is empty.',
    }
  }
  if (isUncOrDevicePath(trimmed) || trimmed.startsWith('~')) {
    return {
      ok: false,
      reason: 'Network share, device, and home-relative paths are forbidden over remote control.',
    }
  }

  const isFileUrl = /^file:/iu.test(trimmed)
  const isWinAbs = /^[A-Za-z]:[\\/]/u.test(trimmed)
  const isPosixAbs = trimmed.startsWith('/') && !trimmed.startsWith('//')

  if (!isFileUrl && !isWinAbs && !isPosixAbs) {
    return validateRemoteWorkspaceRelativePath(trimmed)
  }

  let checkPath: string
  if (isFileUrl) {
    if (!/^file:\/\/(?:localhost)?\//iu.test(trimmed)) {
      return {
        ok: false,
        reason: 'Only local file:/// URLs are permitted for same-Project remote previews.',
      }
    }
    if (FORBIDDEN_ENCODED_PATH_SEQUENCE_RE.test(trimmed)) {
      return {
        ok: false,
        reason: 'Encoded path separators or traversal sequences are forbidden over remote control.',
      }
    }
    const rawPathname = trimmed.replace(/^file:\/\/(?:localhost)?/iu, '')
    try {
      checkPath = decodeURIComponent(rawPathname)
    } catch {
      return {
        ok: false,
        reason: 'File URL contains invalid percent-encoding.',
      }
    }
    if (/[\0\r\n]/u.test(checkPath)) {
      return {
        ok: false,
        reason: 'File URL decodes to forbidden control characters.',
      }
    }
    if (/^\/[A-Za-z]:[\\/]/u.test(checkPath)) {
      checkPath = checkPath.slice(1)
    }
  } else {
    if (trimmed.includes('%')) {
      return {
        ok: false,
        reason: 'Encoded characters are forbidden in literal remote paths.',
      }
    }
    if (isPosixAbs && trimmed.includes('\\')) {
      return {
        ok: false,
        reason: 'Backslashes are forbidden in POSIX remote paths.',
      }
    }
    checkPath = trimmed
  }

  if (isUncOrDevicePath(checkPath) || hasWindowsReservedDeviceSegment(checkPath)) {
    return {
      ok: false,
      reason: 'Network share or system device paths are forbidden over remote control.',
    }
  }

  const slashNormalized = checkPath.replaceAll('\\', '/')
  const bodyAfterRoot = /^[A-Za-z]:\//u.test(slashNormalized)
    ? slashNormalized.slice(3)
    : slashNormalized.startsWith('/')
      ? slashNormalized.slice(1)
      : ''
  const segments = bodyAfterRoot.split('/')
  if (
    segments.length === 0 ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    return {
      ok: false,
      reason: 'Path traversal and empty segments are forbidden over remote control.',
    }
  }
  if (SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(bodyAfterRoot))) {
    return {
      ok: false,
      reason: 'Access to sensitive repository or credential paths is blocked remotely.',
    }
  }
  const baseName = segments.at(-1) ?? ''
  if (SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(baseName))) {
    return {
      ok: false,
      reason: 'Access to sensitive environment or key files is blocked remotely.',
    }
  }
  return { ok: true, normalized: trimmed }
}
