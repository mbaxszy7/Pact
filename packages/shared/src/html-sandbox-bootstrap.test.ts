// @vitest-environment jsdom
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

import {
  buildSandboxBridgeScript,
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

  it('matches Space, Digit, Punctuation, and + custom bindings in buildSandboxBridgeScript while blocking Dead and AltGraph events', () => {
    const script = buildSandboxBridgeScript('tok_sandbox_1234', true)
    const posted: unknown[] = []
    const fakeParent = {
      postMessage: (msg: unknown) => {
        posted.push(msg)
      },
    }
    const winListeners = new Map<string, ((ev: unknown) => void)[]>()
    const docListeners = new Map<string, ((ev: unknown) => void)[]>()
    const sandboxWin = {
      parent: fakeParent,
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        const list = winListeners.get(type) ?? []
        list.push(fn)
        winListeners.set(type, list)
      },
    }
    const sandboxDoc = {
      documentElement: document.documentElement,
      activeElement: document.body,
      readyState: 'complete',
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        const list = docListeners.get(type) ?? []
        list.push(fn)
        docListeners.set(type, list)
      },
    }

    runInNewContext(script, {
      window: sandboxWin,
      document: sandboxDoc,
      requestAnimationFrame: () => 0,
    })

    const sendMsg = (data: unknown) => {
      for (const fn of winListeners.get('message') ?? []) {
        fn({ source: fakeParent, data })
      }
    }
    const sendKey = (ev: Record<string, unknown>) => {
      for (const fn of docListeners.get('keydown') ?? []) {
        fn({ preventDefault: () => undefined, ...ev })
      }
    }

    // Configure Space and Alt+1 custom bindings on macOS.
    sendMsg({
      type: 'pact-shortcuts',
      platform: 'mac',
      toggleExpand: 'Mod+Space',
      closePreview: 'Alt+1',
    })

    // Dead and AltGraph are suppressed cleanly.
    sendKey({ key: 'Dead', code: 'Digit1', altKey: true })
    sendKey({
      key: '1',
      code: 'Digit1',
      altKey: true,
      getModifierState: (mod: string) => mod === 'AltGraph',
    })
    expect(posted).toHaveLength(0)

    // Mod+Space -> toggle-expand; Alt+1 (even when macOS produces '¡' for event.key!) -> close-preview.
    sendKey({ key: ' ', code: 'Space', metaKey: true })
    sendKey({ key: '¡', code: 'Digit1', altKey: true })
    expect(posted).toEqual([
      { type: 'pact-sandbox-shortcut', token: 'tok_sandbox_1234', action: 'toggle-expand' },
      { type: 'pact-sandbox-shortcut', token: 'tok_sandbox_1234', action: 'close-preview' },
    ])

    // Configure Mod++ and Alt+] custom bindings.
    posted.length = 0
    sendMsg({
      type: 'pact-shortcuts',
      platform: 'mac',
      toggleExpand: 'Mod+Shift++',
      closePreview: 'Alt+]',
    })
    sendKey({ key: '+', code: 'Equal', metaKey: true, shiftKey: true })
    sendKey({ key: '‘', code: 'BracketRight', altKey: true })
    expect(posted).toEqual([
      { type: 'pact-sandbox-shortcut', token: 'tok_sandbox_1234', action: 'toggle-expand' },
      { type: 'pact-sandbox-shortcut', token: 'tok_sandbox_1234', action: 'close-preview' },
    ])

    // AZERTY parity & unknown modifier rejection: Cmd+Z on AZERTY (key: 'z', code: 'KeyW') must NOT match Mod+W, while Option+W (altKey: true, key: '∑', code: 'KeyW') matches Alt+W.
    posted.length = 0
    sendMsg({
      type: 'pact-shortcuts',
      platform: 'mac',
      toggleExpand: 'Bogus+W',
      closePreview: 'Mod+W',
    })
    sendKey({ key: 'w', code: 'KeyZ', metaKey: false })
    sendKey({ key: 'z', code: 'KeyW', metaKey: true })
    expect(posted).toHaveLength(0)
    sendKey({ key: 'w', code: 'KeyZ', metaKey: true })
    expect(posted).toEqual([
      { type: 'pact-sandbox-shortcut', token: 'tok_sandbox_1234', action: 'close-preview' },
    ])

    // Cmd / Option aliases match identically to Meta / Alt.
    posted.length = 0
    sendMsg({
      type: 'pact-shortcuts',
      platform: 'mac',
      toggleExpand: 'Cmd+Option+F',
      closePreview: 'CommandOrControl+W',
    })
    sendKey({ key: 'ƒ', code: 'KeyF', metaKey: true, altKey: true })
    sendKey({ key: 'w', code: 'KeyW', metaKey: true })
    expect(posted).toEqual([
      { type: 'pact-sandbox-shortcut', token: 'tok_sandbox_1234', action: 'toggle-expand' },
      { type: 'pact-sandbox-shortcut', token: 'tok_sandbox_1234', action: 'close-preview' },
    ])
    // Non-Latin Cyrillic layout (key: 'ц', code: 'KeyW') ALSO matches Mod+W via physical KeyW fallback!
    posted.length = 0
    sendKey({ key: 'ц', code: 'KeyW', metaKey: true })
    expect(posted).toEqual([
      { type: 'pact-sandbox-shortcut', token: 'tok_sandbox_1234', action: 'close-preview' },
    ])
  })
})
