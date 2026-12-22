export const HTML_SANDBOX_MIN_HEIGHT = 120
export const HTML_SANDBOX_MAX_HEIGHT = 480
export const HTML_SANDBOX_DEFAULT_HEIGHT = 240
export const HTML_SANDBOX_FRAME_URL = 'pact-sandbox://preview/frame'

/**
 * Ironclad offline CSP injected as the first tag inside every sandboxed HTML preview.
 * Blocks all network requests (connect-src 'none'), external resources, nested frames,
 * plugins, base-URI hijacking, and form submissions while allowing local inline UI scripts.
 */
export const HTML_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';"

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
  return [
    `:root, html.light, html[data-theme="light"] {`,
    `  color-scheme: light;`,
    `  --background: #ebf5ff; --surface: #fafdff; --card: #ffffff;`,
    `  --foreground: #0a0d12; --muted-foreground: #525b6b;`,
    `  --border: rgba(15, 23, 42, 0.12); --primary: #0069e0; --primary-foreground: #ffffff;`,
    `  --sb-thumb: rgba(100, 116, 139, 0.26); --sb-thumb-hover: rgba(71, 85, 105, 0.44);`,
    `}`,
    `html.dark, html[data-theme="dark"] {`,
    `  color-scheme: dark;`,
    `  --background: #0f1720; --surface: #141e28; --card: #1d2a36;`,
    `  --foreground: #f2f7fb; --muted-foreground: #a1adbf;`,
    `  --border: rgba(241, 245, 249, 0.14); --primary: #67b1ff; --primary-foreground: #0a0d12;`,
    `  --sb-thumb: rgba(148, 163, 184, 0.24); --sb-thumb-hover: rgba(186, 202, 222, 0.40);`,
    `}`,
    `::-webkit-scrollbar { width: 6px; height: 6px; }`,
    `::-webkit-scrollbar-track, ::-webkit-scrollbar-corner { background: transparent; }`,
    `::-webkit-scrollbar-thumb { border-radius: 9999px; background: var(--sb-thumb); }`,
    `::-webkit-scrollbar-thumb:hover { background: var(--sb-thumb-hover); }`,
    `html, body {`,
    `  margin: 0; padding: 0;`,
    `  background: var(--surface); color: var(--foreground);`,
    `  font-family: -apple-system, BlinkMacSystemFont, "Inter", "PingFang SC", "Segoe UI", sans-serif;`,
    `  font-size: 13px; line-height: 1.5; -webkit-font-smoothing: antialiased;`,
    fullHeight ? `  min-height: 100%;` : `  overflow-x: auto;`,
    `}`,
    fullHeight
      ? `body { box-sizing: border-box; display: flow-root; }`
      : `body { padding: 12px; box-sizing: border-box; display: flow-root; }`,
  ].join('\n')
}

function buildBridgeScript(token: string, fullHeight: boolean): string {
  const safeToken = JSON.stringify(token)
  return [
    `(function () {`,
    `  var token = ${safeToken};`,
    `  var fullHeight = ${fullHeight ? 'true' : 'false'};`,
    `  var applyTheme = function (theme) {`,
    `    var next = theme === 'light' ? 'light' : 'dark';`,
    `    var root = document.documentElement;`,
    `    root.classList.remove('light', 'dark');`,
    `    root.classList.add(next);`,
    `    root.setAttribute('data-theme', next);`,
    `  };`,
    `  window.addEventListener('message', function (event) {`,
    `    if (event.source !== window.parent) return;`,
    `    var data = event.data;`,
    `    if (!data || typeof data !== 'object') return;`,
    `    if (data.type === 'pact-theme' && (data.theme === 'light' || data.theme === 'dark')) {`,
    `      applyTheme(data.theme);`,
    `    }`,
    `  });`,
    `  document.addEventListener('click', function (event) {`,
    `    var target = event.target;`,
    `    if (!target || typeof target.closest !== 'function') return;`,
    `    var anchor = target.closest('a[href]');`,
    `    if (!anchor) return;`,
    `    var href = (anchor.getAttribute('href') || '').trim();`,
    `    if (/^(?:https?:|mailto:|\\/\\/)/i.test(href)) {`,
    `      event.preventDefault();`,
    `      try { window.parent.postMessage({ type: 'pact-sandbox-external-link', token: token, href: href.slice(0, 512) }, '*'); } catch (_) {}`,
    `    }`,
    `  }, true);`,
    `  document.addEventListener('keydown', function (event) {`,
    `    var active = document.activeElement;`,
    `    var tag = active && active.tagName ? String(active.tagName).toLowerCase() : '';`,
    `    var isEditable = tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(active && active.isContentEditable);`,
    `    if (isEditable) return;`,
    `    var isEscape = event.key === 'Escape' && !event.ctrlKey && !event.metaKey && !event.altKey;`,
    `    var isExpand = (event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && String(event.key).toLowerCase() === 'f';`,
    `    if (!isEscape && !isExpand) return;`,
    `    try {`,
    `      window.parent.postMessage({`,
    `        type: 'pact-sandbox-shortcut',`,
    `        token: token,`,
    `        action: isEscape ? 'escape' : 'toggle-expand',`,
    `      }, '*');`,
    `    } catch (_) {}`,
    `  });`,
    `  if (fullHeight) return;`,
    `  var scheduled = false;`,
    `  var lastReported = -1;`,
    `  var reportHeight = function () {`,
    `    scheduled = false;`,
    `    var body = document.body;`,
    `    var rectH = body ? Math.ceil(body.getBoundingClientRect().height) : 0;`,
    `    var scrollH = body ? Math.ceil(body.scrollHeight) : 0;`,
    `    var h = Math.max(rectH, scrollH);`,
    `    if (!Number.isFinite(h) || h <= 0 || h === lastReported) return;`,
    `    lastReported = h;`,
    `    try { window.parent.postMessage({ type: 'pact-embed-height', token: token, height: h }, '*'); } catch (_) {}`,
    `  };`,
    `  var schedule = function () {`,
    `    if (scheduled) return;`,
    `    scheduled = true;`,
    `    requestAnimationFrame(reportHeight);`,
    `  };`,
    `  if (typeof ResizeObserver === 'function') {`,
    `    var observer = new ResizeObserver(schedule);`,
    `    var attach = function () {`,
    `      if (document.body) observer.observe(document.body);`,
    `      if (document.documentElement) observer.observe(document.documentElement);`,
    `      schedule();`,
    `    };`,
    `    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', attach, { once: true });`,
    `    else attach();`,
    `  }`,
    `  window.addEventListener('load', schedule);`,
    `})();`,
  ].join('\n')
}

function stripUnsafeMetaFromContainer(root: ParentNode): void {
  for (const base of root.querySelectorAll('base')) {
    base.remove()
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

export type HtmlSandboxShortcutAction = 'escape' | 'toggle-expand'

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
  return action === 'escape' || action === 'toggle-expand' ? action : undefined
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
