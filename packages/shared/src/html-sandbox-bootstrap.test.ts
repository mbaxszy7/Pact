// @vitest-environment jsdom
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

import {
  HTML_SANDBOX_BOOTSTRAP_HTML,
  HTML_SANDBOX_CSP,
  HTML_SANDBOX_FRAME_URL,
  WEB_HTML_SANDBOX_CSP,
  WEB_HTML_SANDBOX_FRAME_URL,
} from './html-sandbox-bootstrap.js'

describe('shared html-sandbox-bootstrap', () => {
  it('enforces offline connect-src none CSP for both desktop and web sandbox endpoints', () => {
    expect(HTML_SANDBOX_FRAME_URL).toBe('pact-sandbox://preview/frame')
    expect(WEB_HTML_SANDBOX_FRAME_URL).toBe('/__pact_sandbox/frame')
    expect(HTML_SANDBOX_CSP).toContain("connect-src 'none'")
    expect(WEB_HTML_SANDBOX_CSP).toContain("connect-src 'none'")
    expect(WEB_HTML_SANDBOX_CSP).toContain("frame-ancestors 'self'")
    expect(WEB_HTML_SANDBOX_CSP).toContain('sandbox allow-scripts')
    expect(HTML_SANDBOX_BOOTSTRAP_HTML).toContain('new DOMParser()')
    expect(HTML_SANDBOX_BOOTSTRAP_HTML).toContain('pact-sandbox-ready')
  })

  it('strips untrusted base and meta tags including inside template elements inside the sandbox bootstrap', () => {
    const match = HTML_SANDBOX_BOOTSTRAP_HTML.match(/<script>([\s\S]*?)<\/script>/u)
    expect(match?.[1]).toBeTruthy()
    const scriptBody = match![1]!

    // Verify bootstrap handles rawHtml sanitization cleanly when invoked with an untrusted payload.
    const written: string[] = []
    const openSpy = vi.spyOn(document, 'open').mockReturnValue(null)
    const writeSpy = vi.spyOn(document, 'write').mockImplementation((...args: string[]) => {
      written.push(args.join(''))
    })
    const closeSpy = vi.spyOn(document, 'close').mockImplementation(() => undefined)

    try {
      // Execute the exact literal bootstrap <script> IIFE inside the jsdom window context
      runInNewContext(scriptBody, {
        window,
        document,
        DOMParser: window.DOMParser,
      })
      window.dispatchEvent(
        new MessageEvent('message', {
          source: window.parent,
          data: {
            type: 'pact-render',
            rawHtml:
              '<!doctype html><html><head><base href="https://evil.example/"><meta http-equiv="refresh" content="0;url=https://evil.example"><template><meta http-equiv="Content-Security-Policy" content="default-src *"><base href="https://evil.example/"><noscript><img src="https://evil.example/tpl"></noscript></template></head><body><noscript><p title="</noscript><meta http-equiv=refresh content=\'0;url=https://evil.example/mxss\'>"></p></noscript><p>Safe</p></body></html>',
            theme: 'dark',
            token: 'test-nonce-1',
            fullHeight: false,
          },
        }),
      )
    } finally {
      openSpy.mockRestore()
      writeSpy.mockRestore()
      closeSpy.mockRestore()
    }

    expect(written).toHaveLength(1)
    const rendered = written[0]!
    expect(rendered).toContain('<p>Safe</p>')
    expect(rendered).toContain('data-theme="dark"')
    expect(rendered).toContain(`content="${HTML_SANDBOX_CSP}"`)
    expect(rendered).not.toContain('<noscript')
    expect(rendered).not.toContain('evil.example')
    expect(rendered).not.toContain('http-equiv="refresh"')
    expect(rendered).not.toContain('http-equiv=refresh')
    expect(rendered).not.toContain('default-src *')
  })

  it('ignores legacy raw html payloads without consuming the one-shot render gate (R08)', () => {
    const match = HTML_SANDBOX_BOOTSTRAP_HTML.match(/<script>([\s\S]*?)<\/script>/u)
    expect(match?.[1]).toBeTruthy()
    const scriptBody = match![1]!

    const written: string[] = []
    const openSpy = vi.spyOn(document, 'open').mockReturnValue(null)
    const writeSpy = vi.spyOn(document, 'write').mockImplementation((...args: string[]) => {
      written.push(args.join(''))
    })
    const closeSpy = vi.spyOn(document, 'close').mockImplementation(() => undefined)

    try {
      runInNewContext(scriptBody, {
        window,
        document,
        DOMParser: window.DOMParser,
      })
      window.dispatchEvent(
        new MessageEvent('message', {
          source: window.parent,
          data: {
            type: 'pact-render',
            html: '<script>window.__legacy=1</script><p>Legacy</p>',
          },
        }),
      )
      expect(written).toHaveLength(0)

      window.dispatchEvent(
        new MessageEvent('message', {
          source: window.parent,
          data: {
            type: 'pact-render',
            rawHtml: '<p>Modern</p>',
            theme: 'light',
            token: 'valid-token-1234',
            fullHeight: false,
          },
        }),
      )
    } finally {
      openSpy.mockRestore()
      writeSpy.mockRestore()
      closeSpy.mockRestore()
    }

    expect(written).toHaveLength(1)
    expect(written[0]).toContain('<p>Modern</p>')
    expect(written[0]).not.toContain('window.__legacy')
  })
})
