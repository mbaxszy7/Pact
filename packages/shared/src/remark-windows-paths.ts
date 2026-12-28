const WINDOWS_BACKSLASH_PATH_RE = /^(?:[a-zA-Z]:\\|\.\.?\\)/u
const COMMON_HTML_ENTITY_RE = /&(?:#x([0-9a-fA-F]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/gu

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

function decodeHtmlCharRefsPreservingBackslashes(raw: string): string {
  return raw.replace(
    COMMON_HTML_ENTITY_RE,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (named) return NAMED_HTML_ENTITIES[named] ?? match
      const codePoint = hex ? Number.parseInt(hex, 16) : dec ? Number.parseInt(dec, 10) : Number.NaN
      if (!Number.isInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return match
      if (codePoint >= 0xd800 && codePoint <= 0xdfff) return match
      return String.fromCodePoint(codePoint)
    },
  )
}

interface FromMarkdownToken {
  readonly type: string
}

interface FromMarkdownNode {
  url?: string
}

interface FromMarkdownContext {
  readonly stack: FromMarkdownNode[]
  resume(): string
  sliceSerialize(token: FromMarkdownToken): string
}

interface FromMarkdownExtension {
  exit?: Record<string, (this: FromMarkdownContext, token: FromMarkdownToken) => void>
}

interface RemarkProcessorLike {
  data(): { fromMarkdownExtensions?: unknown[] | undefined }
}

function exitDestinationString(this: FromMarkdownContext, token: FromMarkdownToken): void {
  const data = this.resume()
  const raw = this.sliceSerialize(token)
  const node = this.stack.at(-1)
  if (node) {
    node.url = WINDOWS_BACKSLASH_PATH_RE.test(raw)
      ? decodeHtmlCharRefsPreservingBackslashes(raw)
      : data
  }
}

function remarkKeepWindowsPathsPlugin(this: RemarkProcessorLike): void {
  const data = this.data()
  const existing = data.fromMarkdownExtensions
  const extensions: unknown[] = Array.isArray(existing) ? existing : []
  if (!Array.isArray(existing)) {
    data.fromMarkdownExtensions = extensions
  }
  const extension: FromMarkdownExtension = {
    exit: {
      resourceDestinationString: exitDestinationString,
      definitionDestinationString: exitDestinationString,
    },
  }
  extensions.push(extension)
}

/**
 * Remark plugin that preserves literal backslashes inside Windows drive-letter link/image
 * destinations (e.g. `C:\git-repos\Pact-public\.pact-data\shot.png`) so CommonMark escape
 * processing does not strip `\.`, `\-`, or `\_` while leaving normal prose and URLs untouched.
 */
export const remarkKeepWindowsPaths = remarkKeepWindowsPathsPlugin
