import { NATIVE_PERMISSION_TIMEOUT_MS } from '@pact/contracts'

/** Pauses only the Adapter's silence deadline while a real native approval is pending. */
export class NativePermissionWait {
  private count = 0
  private readonly listeners = new Set<() => void>()
  get waiting(): boolean {
    return this.count > 0
  }
  begin(): () => void {
    this.count += 1
    for (const listener of this.listeners) listener()
    let ended = false
    return () => {
      if (ended) return
      ended = true
      this.count -= 1
      for (const listener of this.listeners) listener()
    }
  }
  subscribe(listener: () => void): () => void {
    if (this.listeners.size >= 65) throw new Error('Native wait listener capacity exceeded.')
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  /** The parent UI owns its own deadline; this bound also covers a lost callback. */
  static async decision<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted)
      throw new Error('The native interaction was interrupted without a user decision.')
    let timeout: ReturnType<typeof setTimeout> | undefined
    let abort: (() => void) | undefined
    const stopped = new Promise<T>((_resolve, reject) => {
      abort = () =>
        reject(new Error('The native interaction was interrupted without a user decision.'))
      signal.addEventListener('abort', abort, { once: true })
      timeout = setTimeout(
        () => reject(new Error('The native interaction expired without a user decision.')),
        NATIVE_PERMISSION_TIMEOUT_MS,
      )
    })
    try {
      return await Promise.race([work, stopped])
    } finally {
      if (timeout) clearTimeout(timeout)
      if (abort) signal.removeEventListener('abort', abort)
    }
  }
}

function redactNativePermissionText(value: string): string {
  return value
    .replace(
      /((?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/)[^\s/?#@"':]*:[^\s/?#@"']*@/giu,
      '$1[redacted]@',
    )
    .replace(/(https?:\/\/)[^\s/?#@"']+@/giu, '$1[redacted]@')
    .replace(/(\bcookie[ \t]*:[ \t]*)[^\r\n"']+/giu, '$1[redacted]')
    .replace(
      /(\bauthorization[ \t]*:[ \t]*)[a-z][\w.-]*[ \t]+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"']+)/giu,
      '$1[redacted]',
    )
    .replace(
      /(?<!-)\b(bearer\s+)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;:"'=][^\s,;"']*)/giu,
      '$1[redacted]',
    )
    .replace(
      /(?<![a-z0-9_-])(--(?:[a-z0-9]+[-_])*(?:api[-_]key|token|password|passwd|pwd|secret|authorization|auth|cookie|credential|private[-_]key|access[-_]key|session[-_]key|bearer|jwt|dsn)(?:=|[ \t]+))(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s;"']+)/giu,
      '$1[redacted]',
    )
    .replace(
      /(?<![a-z0-9_-])((?:-u|--user)(?:=|[ \t]+))("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s;"']+)/giu,
      (match, flag: string, argument: string) =>
        argument.includes(':') ? flag + '[redacted]' : match,
    )
    .replace(
      /([?&][\w.-]*?(?:api[ _-]?key|auth(?:orization)?|cookie|password|passwd|pwd|secret|token|credential|private[ _-]?key|access[ _-]?key|session[ _-]?key|bearer|jwt|dsn)=)[^&#\s"']+/giu,
      '$1[redacted]',
    )
    .replace(
      /((?:api[ _-]?key|auth(?:orization)?|cookie|password|passwd|pwd|secret|token|credential|private[ _-]?key|access[ _-]?key|session[ _-]?key|bearer|jwt|dsn)["']?\s*[:=]\s*)(?!\[redacted\](?:[&#\s,;'")\]]|$))(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;"']+)/giu,
      // Preserve JSON delimiters when a sanitized argument is embedded in the final display.
      (_match, prefix: string) =>
        prefix + (/"\s*:\s*$/u.test(prefix) ? '"[redacted]"' : '[redacted]'),
    )
}

const sensitiveKey = (key: string): boolean => {
  const words = key
    .replace(/([A-Z])([A-Z][a-z])/gu, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replace(/[^a-z]+/giu, ' ')
  return /\b(?:password|passwd|pwd|secrets?|tokens?|api ?key|authorization|auth|cookies?|credentials?|private ?key|access ?key|session ?key|bearer|jwt|dsn)\b/iu.test(
    words,
  )
}

function invalidArguments(): never {
  throw new Error('Invalid approval arguments')
}

export function formatRedactedApprovalArguments(value: unknown): {
  text: string
  complete: boolean
} {
  const ancestors = new WeakSet<object>()
  let remaining = 4096
  let bytes = 64 * 1024
  const visit = (node: unknown, depth: number): unknown => {
    if (depth > 8 || --remaining < 0) return invalidArguments()
    if (node === null || typeof node === 'boolean' || Number.isFinite(node)) return node
    if (typeof node === 'string') {
      bytes -= Buffer.byteLength(node)
      if (bytes < 0) return invalidArguments()
      return redactNativePermissionText(node)
    }
    if (!node || typeof node !== 'object' || ancestors.has(node)) return invalidArguments()
    ancestors.add(node)
    const array = Array.isArray(node)
    if (
      !array &&
      Object.getPrototypeOf(node) !== Object.prototype &&
      Object.getPrototypeOf(node) !== null
    )
      return invalidArguments()
    const keys = Object.keys(node)
    if (
      keys.length > remaining ||
      (array && node.length !== keys.length) ||
      Object.getOwnPropertySymbols(node).length
    )
      return invalidArguments()
    const entries: [string, unknown][] = []
    for (const [index, key] of keys.entries()) {
      bytes -= Buffer.byteLength(key)
      const field = Object.getOwnPropertyDescriptor(node, key)
      if (bytes < 0 || !field || !('value' in field) || (array && key !== String(index)))
        return invalidArguments()
      if (!array && field.value === undefined) continue
      const redact = !array && sensitiveKey(key)
      entries.push([key, redact ? '[redacted]' : visit(field.value, depth + 1)])
    }
    ancestors.delete(node)
    return array ? entries.map(([, item]) => item) : Object.fromEntries(entries)
  }
  try {
    return { text: JSON.stringify(visit(value, 0)), complete: true }
  } catch {
    return { text: '[unrepresentable arguments]', complete: false }
  }
}

export function nativeApprovalDisplayFits(value: string, maximum = 4096): boolean {
  return Buffer.byteLength(redactNativePermissionText(value)) <= maximum - 16
}

export function safeNativePermissionText(value: string, maximum = 4096): string {
  const redacted = redactNativePermissionText(value)
  let result = '',
    bytes = 0
  for (const character of redacted) {
    const size = Buffer.byteLength(character)
    if (bytes + size > maximum - 16) return `${result}\n[truncated]`
    result += character
    bytes += size
  }
  return result
}

/** Session approval is omitted when its exact native rule cannot be displayed safely. */
export function exactNativeSessionScope(lines: string[]): string | undefined {
  if (!lines.length) return undefined
  const raw = lines.join('\n')
  return nativeApprovalDisplayFits(raw, 1024) && redactNativePermissionText(raw) === raw
    ? raw
    : undefined
}
