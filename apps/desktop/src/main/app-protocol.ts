import { net, protocol } from 'electron'
import { isAbsolute, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { MediaPreviewGrantRegistry } from './media-preview-grant-registry'

const APP_SCHEME = 'app'
const SANDBOX_SCHEME = 'pact-sandbox'
const MEDIA_SCHEME = 'pact-media'
const SANDBOX_PREVIEW_URL = 'pact-sandbox://preview/frame'

const SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';"

const SANDBOX_BOOTSTRAP_HTML = [
  '<!doctype html>',
  '<html>',
  '<head>',
  '<meta charset="UTF-8" />',
  '<script>',
  '(function () {',
  '  var rendered = false;',
  '  var onMessage = function (event) {',
  '    if (rendered || event.source !== window.parent) return;',
  '    var data = event.data;',
  "    if (!data || typeof data !== 'object') return;",
  "    if (data.type === 'pact-sandbox-ping') {",
  "      try { window.parent.postMessage({ type: 'pact-sandbox-ready' }, '*'); } catch (_) {}",
  '      return;',
  '    }',
  "    if (data.type !== 'pact-render' || typeof data.html !== 'string') return;",
  '    rendered = true;',
  "    window.removeEventListener('message', onMessage);",
  '    document.open();',
  '    document.write(data.html);',
  '    document.close();',
  '  };',
  "  window.addEventListener('message', onMessage);",
  "  try { window.parent.postMessage({ type: 'pact-sandbox-ready' }, '*'); } catch (_) {}",
  '})();',
  '</script>',
  '</head>',
  '<body></body>',
  '</html>',
].join('\n')

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
    },
  },
  {
    scheme: SANDBOX_SCHEME,
    privileges: {
      standard: true,
      secure: true,
    },
  },
  {
    // Intentionally omits `supportFetchAPI` and `corsEnabled`: only native `<img>` decoding
    // consumes `pact-media://` streams; Renderer JS cannot `fetch()` raw file bytes.
    scheme: MEDIA_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      stream: true,
    },
  },
])

export function registerAppProtocol(
  rendererRoot: string,
  mediaGrants?: MediaPreviewGrantRegistry,
): void {
  protocol.handle(APP_SCHEME, (request) => {
    const url = new URL(request.url)
    const pathname = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)
    const filePath = resolve(rendererRoot, `.${pathname}`)
    const relativePath = relative(rendererRoot, filePath)

    if (relativePath.startsWith('..') || isAbsolute(relativePath)) {
      return new Response('Not found', { status: 404 })
    }

    return net.fetch(pathToFileURL(filePath).toString())
  })

  protocol.handle(SANDBOX_SCHEME, (request) => {
    if (request.method !== 'GET' || request.url !== SANDBOX_PREVIEW_URL) {
      return new Response('Not found', { status: 404 })
    }
    return new Response(SANDBOX_BOOTSTRAP_HTML, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': SANDBOX_CSP,
        'Connection-Allowlist': '()',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    })
  })

  protocol.handle(MEDIA_SCHEME, (request) => {
    if (!mediaGrants) return new Response('Not found', { status: 404 })
    return mediaGrants.handleProtocolRequest(request)
  })
}
