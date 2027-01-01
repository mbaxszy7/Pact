import {
  buildSandboxBridgeScript,
  buildSandboxThemeCss,
  HTML_SANDBOX_CSP,
  HTML_SANDBOX_FRAME_URL,
  WEB_HTML_SANDBOX_FRAME_URL,
} from '@pact/shared/html-sandbox-bootstrap'

export const HTML_SANDBOX_MIN_HEIGHT = 120
export const HTML_SANDBOX_MAX_HEIGHT = 480
export const HTML_SANDBOX_DEFAULT_HEIGHT = 240
export { HTML_SANDBOX_CSP, HTML_SANDBOX_FRAME_URL, WEB_HTML_SANDBOX_FRAME_URL }

export function resolveHtmlSandboxFrameUrl(isWeb: boolean): string {
  return isWeb ? WEB_HTML_SANDBOX_FRAME_URL : HTML_SANDBOX_FRAME_URL
}

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{8,128}$/u
const BLOCKED_HTTP_EQUIV = new Set([
  'content-security-policy',
  'content-security-policy-report-only',
  'refresh',
])

/**
 * Strip untrusted `<meta http-equiv="Content-Security-Policy|refresh">` and `<base>` tags.
 * When DOMParser is available, uses the browser's HTML5 parser so HTML comments, character
 * references, and malformed tags cannot spoof head structure.
 */
function stripUntrustedDocumentMeta(rawHtml: string): string {
  return rawHtml
    .replace(
      /<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"(?:content-security-policy(?:-report-only)?|refresh)"|'(?:content-security-policy(?:-report-only)?|refresh)'|(?:content-security-policy(?:-report-only)?|refresh)(?=[\s/>]))[^>]*>/giu,
      '',
    )
    .replace(/<base\b[^>]*>/giu, '')
}

function buildThemeCss(fullHeight: boolean): string {
  return buildSandboxThemeCss(fullHeight)
}

function buildBridgeScript(token: string, fullHeight: boolean): string {
  return buildSandboxBridgeScript(token, fullHeight)
}

function stripUnsafeMetaFromContainer(root: ParentNode): void {
  for (const base of root.querySelectorAll('base')) {
    base.remove()
  }
  for (const noscript of root.querySelectorAll('noscript')) {
    noscript.remove()
  }
  for (const meta of root.querySelectorAll('meta[http-equiv]')) {
    const equiv = (meta.getAttribute('http-equiv') ?? '').trim().toLowerCase()
    if (BLOCKED_HTTP_EQUIV.has(equiv)) {
      meta.remove()
    }
  }
  for (const tpl of root.querySelectorAll('template')) {
    if ('content' in tpl && tpl.content) {
      stripUnsafeMetaFromContainer(tpl.content)
    }
  }
}

export function buildSandboxedHtmlSrcdoc(
  rawHtml: string,
  options: { theme: 'light' | 'dark'; token: string; fullHeight?: boolean | undefined },
): string {
  if (!TOKEN_PATTERN.test(options.token)) {
    throw new Error('Invalid sandbox embed nonce token.')
  }
  const themeClass = options.theme === 'light' ? 'light' : 'dark'
  const fullHeight = Boolean(options.fullHeight)

  if (typeof DOMParser === 'function') {
    const parser = new DOMParser()
    const doc = parser.parseFromString(rawHtml, 'text/html')
    stripUnsafeMetaFromContainer(doc)

    const root = doc.documentElement
    root.classList.remove('light', 'dark')
    root.classList.add(themeClass)
    root.setAttribute('data-theme', themeClass)

    let head = doc.head
    if (!head) {
      head = doc.createElement('head')
      root.insertBefore(head, root.firstChild)
    }

    const charsetMeta = doc.createElement('meta')
    charsetMeta.setAttribute('charset', 'UTF-8')

    const cspMeta = doc.createElement('meta')
    cspMeta.setAttribute('http-equiv', 'Content-Security-Policy')
    cspMeta.setAttribute('content', HTML_SANDBOX_CSP)

    const styleEl = doc.createElement('style')
    styleEl.setAttribute('data-pact-sandbox-theme', '')
    styleEl.textContent = buildThemeCss(fullHeight)

    const scriptEl = doc.createElement('script')
    scriptEl.setAttribute('data-pact-sandbox-bridge', '')
    scriptEl.textContent = buildBridgeScript(options.token, fullHeight)

    head.prepend(charsetMeta, cspMeta, styleEl, scriptEl)
    return `<!doctype html>\n${root.outerHTML}`
  }

  const cleaned = stripUntrustedDocumentMeta(rawHtml)
  return [
    '<!doctype html>',
    `<html class="${themeClass}" data-theme="${themeClass}">`,
    '<head>',
    '<meta charset="UTF-8" />',
    `<meta http-equiv="Content-Security-Policy" content="${HTML_SANDBOX_CSP}" />`,
    `<style data-pact-sandbox-theme>\n${buildThemeCss(fullHeight)}\n</style>`,
    `<script data-pact-sandbox-bridge>\n${buildBridgeScript(options.token, fullHeight)}\n</script>`,
    '</head>',
    '<body>',
    cleaned,
    '</body>',
    '</html>',
  ].join('\n')
}

export function isFullHtmlDocument(code: string): boolean {
  const head = code.slice(0, 512)
  return /<!doctype\s+html\b|<html\b/iu.test(head)
}

export function parseEmbedHeightMessage(
  event: Pick<MessageEvent, 'source' | 'data'>,
  expectedWindow: Window | null,
  expectedToken: string,
): number | undefined {
  if (!expectedWindow || event.source !== expectedWindow) return undefined
  const data: unknown = event.data
  if (!data || typeof data !== 'object') return undefined
  if (Reflect.get(data, 'type') !== 'pact-embed-height') return undefined
  if (Reflect.get(data, 'token') !== expectedToken) return undefined
  const height: unknown = Reflect.get(data, 'height')
  if (typeof height !== 'number' || !Number.isFinite(height)) return undefined
  return Math.max(HTML_SANDBOX_MIN_HEIGHT, Math.min(HTML_SANDBOX_MAX_HEIGHT, Math.ceil(height)))
}

export type HtmlSandboxShortcutAction = 'escape' | 'toggle-expand' | 'close-preview'

export function parseSandboxShortcutMessage(
  event: Pick<MessageEvent, 'source' | 'data'>,
  expectedWindow: Window | null,
  expectedToken: string,
): HtmlSandboxShortcutAction | undefined {
  if (!expectedWindow || event.source !== expectedWindow) return undefined
  const data: unknown = event.data
  if (!data || typeof data !== 'object') return undefined
  if (Reflect.get(data, 'type') !== 'pact-sandbox-shortcut') return undefined
  if (Reflect.get(data, 'token') !== expectedToken) return undefined
  const action: unknown = Reflect.get(data, 'action')
  return action === 'escape' || action === 'toggle-expand' || action === 'close-preview'
    ? action
    : undefined
}

export function parseSandboxExternalLinkMessage(
  event: Pick<MessageEvent, 'source' | 'data'>,
  expectedWindow: Window | null,
  expectedToken: string,
): string | undefined {
  if (!expectedWindow || event.source !== expectedWindow) return undefined
  const data: unknown = event.data
  if (!data || typeof data !== 'object') return undefined
  if (Reflect.get(data, 'type') !== 'pact-sandbox-external-link') return undefined
  if (Reflect.get(data, 'token') !== expectedToken) return undefined
  const href: unknown = Reflect.get(data, 'href')
  return typeof href === 'string' && href.trim().length > 0 ? href.trim().slice(0, 512) : undefined
}

const EXTERNAL_RESOURCE_TAG_RE =
  /<(?:script|img|iframe|audio|video|source)\b[^>]{0,1024}\bsrc\s*=\s*(?:"(?:https?:)?\/\/[^"\s]+"|'(?:https?:)?\/\/[^'\s]+')|<link\b[^>]{0,1024}\bhref\s*=\s*(?:"(?:https?:)?\/\/[^"\s]+"|'(?:https?:)?\/\/[^'\s]+')|@import\s+(?:url\(\s*)?["']?(?:https?:)?\/\/[^"')\s]+/giu

/**
 * Lightweight static probe counting external CDN/network resource references blocked by
 * the offline `pact-sandbox://` CSP so the viewer can surface a calm notice strip.
 */
export function countExternalHtmlResources(html: string): number {
  const sample = html.length > 256 * 1024 ? html.slice(0, 256 * 1024) : html
  const matches = sample.match(EXTERNAL_RESOURCE_TAG_RE)
  return matches ? matches.length : 0
}
