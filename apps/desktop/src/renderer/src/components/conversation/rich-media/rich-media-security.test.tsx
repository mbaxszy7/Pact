// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { CollaborationMarkdownNode } from '@pact/contracts'

import { markdownVisibleProjection } from '../../../../../shared/message-anchor-text'
import { MessageMarkdown, type ProjectFileTarget } from '../MessageMarkdown'
import { parseDeclarativeChart } from './ChartEmbed'
import {
  buildSandboxedHtmlSrcdoc,
  countExternalHtmlResources,
  HTML_SANDBOX_CSP,
  HTML_SANDBOX_MAX_HEIGHT,
  HTML_SANDBOX_MIN_HEIGHT,
  isFullHtmlDocument,
  parseEmbedHeightMessage,
  parseSandboxExternalLinkMessage,
  parseSandboxShortcutMessage,
} from './html-sandbox'
import { HtmlSandboxEmbed } from './HtmlSandboxEmbed'
import {
  acquireHtmlIframeSlot,
  activeHtmlIframeCount,
  MAX_ACTIVE_HTML_IFRAMES,
  releaseHtmlIframeSlot,
  resetHtmlIframePoolForTests,
  setHtmlIframeSlotVisibility,
} from './iframe-viewport-pool'
import { splitMathSegments } from './KatexMath'
import { MAX_RICH_PAYLOAD_BYTES, RichPreviewContext } from './rich-media-types'
import { RichPreviewInspectorPanel } from './RichPreviewInspectorPanel'
import { sanitizeSvgDocument, sanitizeSvgMarkup } from './svg-sanitizer'
import {
  clearWorkspaceImageCache,
  getWorkspaceImageSchedulerStatsForTests,
  MAX_DEFERRED_IMAGE_WAITERS,
  MAX_PENDING_IMAGE_QUEUE,
  resetWorkspaceImageCacheForTests,
  WorkspaceImageEmbed,
} from './WorkspaceImageEmbed'

const TEST_PREVIEW_CTX = { sessionId: 'sess-1' }
const TEST_NONCE = 'a'.repeat(16)
const OTHER_NONCE = 'b'.repeat(16)

afterEach(() => {
  cleanup()
  resetHtmlIframePoolForTests()
  resetWorkspaceImageCacheForTests()
  vi.restoreAllMocks()
})

describe('HTML sandbox isolation & CSP hardening', () => {
  it('strips untrusted CSP/refresh/base meta tags even with comment spoofing and injects Pact CSP first', () => {
    const hostile = [
      '<!-- <head> -->',
      '<!doctype html>',
      '<html>',
      '<head>',
      '<base href="https://evil.example/">',
      '<meta http-equiv="Content-Security-Policy" content="default-src *">',
      '<meta http-equiv="refresh" content="0;url=https://evil.example">',
      '<template><meta http-equiv="refresh" content="0;url=https://evil.example"><base href="https://evil.example/"></template>',
      '</head>',
      '<body><button id="ok">Hi</button></body>',
      '</html>',
    ].join('\n')

    const srcdoc = buildSandboxedHtmlSrcdoc(hostile, {
      theme: 'dark',
      token: TEST_NONCE,
    })

    const doc = new DOMParser().parseFromString(srcdoc, 'text/html')
    expect(doc.querySelectorAll('base')).toHaveLength(0)
    const metas = [...doc.querySelectorAll('meta[http-equiv]')]
    expect(metas).toHaveLength(1)
    expect(metas[0]?.getAttribute('http-equiv')?.toLowerCase()).toBe('content-security-policy')
    expect(metas[0]?.getAttribute('content')).toBe(HTML_SANDBOX_CSP)
    expect(metas[0]?.getAttribute('content')).toContain("connect-src 'none'")
    expect(metas[0]?.getAttribute('content')).toContain("frame-src 'none'")
    expect(metas[0]?.getAttribute('content')).toContain("base-uri 'none'")
    expect(metas[0]?.getAttribute('content')).toContain("form-action 'none'")

    const tpl = doc.querySelector('template')
    expect(tpl?.content.querySelectorAll('base')).toHaveLength(0)
    expect(tpl?.content.querySelectorAll('meta[http-equiv="refresh"]')).toHaveLength(0)
    expect(doc.documentElement.dataset.theme).toBe('dark')
  })

  it('validates postMessage height updates strictly by source + nonce and clamps to 120–480px', () => {
    const iframe = document.createElement('iframe')
    document.body.append(iframe)
    const fakeWin = iframe.contentWindow!
    const otherWin = window

    expect(
      parseEmbedHeightMessage(
        {
          source: fakeWin,
          data: { type: 'pact-embed-height', token: TEST_NONCE, height: 310 },
        },
        fakeWin,
        TEST_NONCE,
      ),
    ).toBe(310)

    expect(
      parseEmbedHeightMessage(
        { source: fakeWin, data: { type: 'pact-embed-height', token: TEST_NONCE, height: 40 } },
        fakeWin,
        TEST_NONCE,
      ),
    ).toBe(HTML_SANDBOX_MIN_HEIGHT)

    expect(
      parseEmbedHeightMessage(
        {
          source: fakeWin,
          data: { type: 'pact-embed-height', token: TEST_NONCE, height: 9999 },
        },
        fakeWin,
        TEST_NONCE,
      ),
    ).toBe(HTML_SANDBOX_MAX_HEIGHT)

    // Wrong source, wrong token, non-finite height, or wrong type are rejected
    expect(
      parseEmbedHeightMessage(
        {
          source: otherWin,
          data: { type: 'pact-embed-height', token: TEST_NONCE, height: 220 },
        },
        fakeWin,
        TEST_NONCE,
      ),
    ).toBeUndefined()
    expect(
      parseEmbedHeightMessage(
        { source: fakeWin, data: { type: 'pact-embed-height', token: OTHER_NONCE, height: 220 } },
        fakeWin,
        TEST_NONCE,
      ),
    ).toBeUndefined()
    expect(
      parseEmbedHeightMessage(
        {
          source: fakeWin,
          data: { type: 'pact-embed-height', token: TEST_NONCE, height: Number.NaN },
        },
        fakeWin,
        TEST_NONCE,
      ),
    ).toBeUndefined()
  })

  it('never mounts iframe while streaming, mounts strict allow-scripts sandbox once complete, and degrades >1 MiB', async () => {
    const htmlFence = '```html preview\n<div>Hello card</div>\n```'
    const { container, rerender } = render(
      <MessageMarkdown content={htmlFence} streaming onOpenProjectFile={() => undefined} />,
    )
    expect(container.querySelector('iframe')).toBeNull()

    rerender(
      <MessageMarkdown content={htmlFence} streaming={false} onOpenProjectFile={() => undefined} />,
    )
    await waitFor(() => {
      expect(container.querySelector('iframe')).not.toBeNull()
    })
    const iframe = container.querySelector('iframe')!
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts')
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-same-origin')
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-top-navigation')
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-popups')
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(iframe.getAttribute('src')).toBe('pact-sandbox://preview/frame')

    // Oversized > 256 KiB HTML degrades cleanly to code view with no iframe
    const hugeHtml = `\`\`\`html preview\n<div>${'a'.repeat(MAX_RICH_PAYLOAD_BYTES + 128)}</div>\n\`\`\``
    const hugeView = render(
      <MessageMarkdown content={hugeHtml} onOpenProjectFile={() => undefined} />,
    )
    expect(hugeView.container.querySelector('iframe')).toBeNull()
    expect(hugeView.container.querySelector('pre')).not.toBeNull()
  })

  it('renders non-preview full HTML documents as Code by default with one-click Preview', async () => {
    expect(isFullHtmlDocument('<!doctype html><html><body>Hi</body></html>')).toBe(true)
    expect(isFullHtmlDocument('<div>snippet</div>')).toBe(false)

    const fullDoc = '```html\n<!doctype html><html><body><p>Doc</p></body></html>\n```'
    const { container } = render(
      <MessageMarkdown content={fullDoc} onOpenProjectFile={() => undefined} />,
    )
    expect(container.querySelector('iframe')).toBeNull()
    expect(container.querySelector('pre')).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    await waitFor(() => {
      expect(container.querySelector('iframe')).not.toBeNull()
    })
  })

  it('bounds active inline HTML iframes to MAX_ACTIVE_HTML_IFRAMES and evicts offscreen LRU slots', () => {
    const evicted: string[] = []
    for (let i = 1; i <= MAX_ACTIVE_HTML_IFRAMES; i++) {
      const id = `slot-${i}`
      expect(acquireHtmlIframeSlot(id, true, () => evicted.push(id))).toBe(true)
    }
    expect(activeHtmlIframeCount()).toBe(MAX_ACTIVE_HTML_IFRAMES)

    // Mark slot-2 offscreen, then acquire slot-5 -> slot-2 is evicted first
    setHtmlIframeSlotVisibility('slot-2', false)
    expect(acquireHtmlIframeSlot('slot-5', true, () => evicted.push('slot-5'))).toBe(true)
    expect(evicted).toEqual(['slot-2'])
    expect(activeHtmlIframeCount()).toBe(MAX_ACTIVE_HTML_IFRAMES)

    for (const id of ['slot-1', 'slot-3', 'slot-4', 'slot-5']) releaseHtmlIframeSlot(id)
    expect(activeHtmlIframeCount()).toBe(0)
  })

  it('promotes a still-visible evicted preview automatically once an active slot releases', () => {
    const evicted: string[] = []
    const granted: string[] = []
    for (let i = 1; i <= MAX_ACTIVE_HTML_IFRAMES; i++) {
      const id = `vis-${i}`
      expect(
        acquireHtmlIframeSlot(
          id,
          true,
          () => evicted.push(id),
          () => granted.push(id),
        ),
      ).toBe(true)
    }
    // 5th visible preview evicts vis-1 (LRU) into waitingVisible
    expect(
      acquireHtmlIframeSlot(
        'vis-5',
        true,
        () => evicted.push('vis-5'),
        () => granted.push('vis-5'),
      ),
    ).toBe(true)
    expect(evicted).toEqual(['vis-1'])
    expect(granted).toEqual([])

    // Releasing vis-2 immediately promotes still-visible vis-1 while staying at 4 active slots
    releaseHtmlIframeSlot('vis-2')
    expect(granted).toEqual(['vis-1'])
    expect(activeHtmlIframeCount()).toBe(MAX_ACTIVE_HTML_IFRAMES)
  })

  it('omits body padding in fullHeight mode, validates shortcut/external-link bridge messages, and counts external CDN resources', () => {
    const inlineSrcdoc = buildSandboxedHtmlSrcdoc('<p>Inline</p>', {
      theme: 'light',
      token: TEST_NONCE,
      fullHeight: false,
    })
    const fullHeightSrcdoc = buildSandboxedHtmlSrcdoc('<p>Full</p>', {
      theme: 'light',
      token: TEST_NONCE,
      fullHeight: true,
    })
    expect(inlineSrcdoc).toContain('body { padding: 12px;')
    expect(fullHeightSrcdoc).not.toContain('body { padding: 12px;')
    expect(MAX_RICH_PAYLOAD_BYTES).toBe(1024 * 1024)

    const iframe = document.createElement('iframe')
    document.body.append(iframe)
    const fakeWin = iframe.contentWindow!

    expect(
      parseSandboxShortcutMessage(
        {
          source: fakeWin,
          data: { type: 'pact-sandbox-shortcut', token: TEST_NONCE, action: 'escape' },
        },
        fakeWin,
        TEST_NONCE,
      ),
    ).toBe('escape')
    expect(
      parseSandboxShortcutMessage(
        {
          source: fakeWin,
          data: { type: 'pact-sandbox-shortcut', token: OTHER_NONCE, action: 'toggle-expand' },
        },
        fakeWin,
        TEST_NONCE,
      ),
    ).toBeUndefined()
    expect(
      parseSandboxExternalLinkMessage(
        {
          source: fakeWin,
          data: {
            type: 'pact-sandbox-external-link',
            token: TEST_NONCE,
            href: 'https://example.com/docs',
          },
        },
        fakeWin,
        TEST_NONCE,
      ),
    ).toBe('https://example.com/docs')
    expect(
      parseSandboxExternalLinkMessage(
        {
          source: window,
          data: {
            type: 'pact-sandbox-external-link',
            token: TEST_NONCE,
            href: 'https://evil.example',
          },
        },
        fakeWin,
        TEST_NONCE,
      ),
    ).toBeUndefined()

    expect(
      countExternalHtmlResources(
        [
          '<link rel="stylesheet" href="https://cdn.example/app.css">',
          '<script src="https://cdn.example/app.js"></script>',
          '<img src="//cdn.example/logo.png">',
          '<style>@import url("https://fonts.example/inter.css");</style>',
          '<img src="data:image/png;base64,AA==">',
        ].join('\n'),
      ),
    ).toBe(4)
  })

  it('delivers pact-render at most once per iframe instance across duplicate ready signals and theme changes', async () => {
    const posted: unknown[] = []

    const { container, rerender } = render(
      <HtmlSandboxEmbed html="<button>Hi</button>" fullHeight />,
    )
    const firstFrame = container.querySelector('iframe')!
    const firstWindow = firstFrame.contentWindow!
    vi.spyOn(firstWindow, 'postMessage').mockImplementation((msg: unknown) => {
      posted.push(msg)
    })

    // onLoad sends lightweight ping, NOT full HTML payload
    fireEvent.load(firstFrame)
    expect(
      posted.filter(
        (m) => typeof m === 'object' && m !== null && Reflect.get(m, 'type') === 'pact-render',
      ),
    ).toHaveLength(0)

    // First pact-sandbox-ready delivers pact-render once
    window.dispatchEvent(
      new MessageEvent('message', { source: firstWindow, data: { type: 'pact-sandbox-ready' } }),
    )
    // Duplicate ready signals and theme flips must NOT re-send pact-render
    window.dispatchEvent(
      new MessageEvent('message', { source: firstWindow, data: { type: 'pact-sandbox-ready' } }),
    )
    window.dispatchEvent(
      new MessageEvent('message', { source: firstWindow, data: { type: 'pact-sandbox-ready' } }),
    )
    document.documentElement.dataset.theme = 'light'
    await new Promise((r) => setTimeout(r, 10))
    expect(
      posted.filter(
        (m) => typeof m === 'object' && m !== null && Reflect.get(m, 'type') === 'pact-render',
      ),
    ).toHaveLength(1)

    // Updating HTML remounts a new iframe instance which receives pact-render once
    rerender(<HtmlSandboxEmbed html="<button>Next</button>" fullHeight />)
    const secondFrame = container.querySelector('iframe')!
    expect(secondFrame).not.toBe(firstFrame)
    const secondWindow = secondFrame.contentWindow!
    vi.spyOn(secondWindow, 'postMessage').mockImplementation((msg: unknown) => {
      posted.push(msg)
    })
    window.dispatchEvent(
      new MessageEvent('message', { source: secondWindow, data: { type: 'pact-sandbox-ready' } }),
    )
    expect(
      posted.filter(
        (m) => typeof m === 'object' && m !== null && Reflect.get(m, 'type') === 'pact-render',
      ),
    ).toHaveLength(2)
  })
})

describe('SVG allowlist sanitizer', () => {
  it('strips active scripts, foreignObject, iframes, style, handlers, external hrefs, CSS escapes, and overlay positioning', () => {
    const hostileSvg = `
      <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100" onload="alert(1)" style="position: fixed; z-index: 9999; fill: red;">
        <script>alert(1)</script>
        <style>body { display: none; }</style>
        <foreignObject><div xmlns="http://www.w3.org/1999/xhtml">xss</div></foreignObject>
        <iframe src="https://evil.example"></iframe>
        <a href="javascript:alert(1)"><rect width="10" height="10" /></a>
        <image href="https://evil.example/track.png" />
        <use xlink:href="https://evil.example/sprite.svg#x" />
        <use href="#safe-box" />
        <defs><linearGradient id="grad"><stop offset="0%" stop-color="#0af"/></linearGradient></defs>
        <rect id="safe-box" x="10" y="10" width="40" height="40" fill="url(#grad)" stroke="url(https://evil.example/s)" onclick="evil()" style="stroke-width: 2; fill: u\\72 l(https://evil.example)" />
      </svg>
    `

    const cleaned = sanitizeSvgMarkup(hostileSvg)
    expect(cleaned).not.toBeNull()
    const doc = new DOMParser().parseFromString(cleaned!, 'image/svg+xml')
    expect(doc.querySelector('script')).toBeNull()
    expect(doc.querySelector('style')).toBeNull()
    expect(doc.querySelector('foreignObject')).toBeNull()
    expect(doc.querySelector('iframe')).toBeNull()
    expect(doc.querySelector('a')).toBeNull()
    expect(doc.querySelector('image')).toBeNull()
    expect(doc.documentElement.getAttribute('onload')).toBeNull()
    expect(doc.documentElement.getAttribute('style')).not.toContain('position')
    expect(doc.documentElement.getAttribute('style')).not.toContain('z-index')

    const rect = doc.querySelector('#safe-box')!
    expect(rect.getAttribute('onclick')).toBeNull()
    expect(rect.getAttribute('fill')).toBe('url(#grad)')
    expect(rect.getAttribute('stroke')).toBeNull()
    expect(rect.getAttribute('style')).toBeNull()

    const uses = [...doc.querySelectorAll('use')]
    expect(uses).toHaveLength(1)
    expect(uses[0]?.getAttribute('href')).toBe('#safe-box')
  })

  it('allows only strictly scoped #id presentation rules for Mermaid diagrams', () => {
    const mermaidSvg = `
      <svg id="pact-mermaid-1" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
        <style>
          @import url("https://evil.example/a.css");
          body { background: red; }
          #pact-mermaid-1 .node rect { fill: #1d2a36; stroke: #67b1ff; position: fixed; }
          #pact-mermaid-1 .evil { fill: url(https://evil.example/a); }
        </style>
        <g class="node"><rect width="20" height="20" /></g>
      </svg>
    `
    const cleaned = sanitizeSvgMarkup(mermaidSvg, { allowScopedStyleForId: 'pact-mermaid-1' })
    expect(cleaned).not.toBeNull()
    expect(cleaned).toContain('#pact-mermaid-1 .node rect')
    expect(cleaned).toContain('fill: #1d2a36')
    expect(cleaned).not.toContain('@import')
    expect(cleaned).not.toContain('body')
    expect(cleaned).not.toContain('position')
    expect(cleaned).not.toContain('https://evil.example')
  })

  it('blocks XML CDATA + HTML5 <desc>/<title> mXSS, CSS image-set/comments, and chained <use> DAG amplification', () => {
    const mxssSvg =
      '<svg xmlns="http://www.w3.org/2000/svg"><desc><g><![CDATA[><style>body{display:none!important}</style><a id="pwn" href="https://evil.example" style="position:fixed;inset:0">spoof</a>]]></g></desc></svg>'
    const cleanedMxss = sanitizeSvgMarkup(mxssSvg)
    const host = document.createElement('div')
    host.innerHTML = cleanedMxss ?? ''
    expect(host.querySelector('a')).toBeNull()
    expect(host.querySelector('style')).toBeNull()
    expect(
      [...host.querySelectorAll('*')].every(
        (el) => el.namespaceURI === 'http://www.w3.org/2000/svg',
      ),
    ).toBe(true)

    const mermaidTitleStyle =
      '<svg id="pact-mermaid-2" xmlns="http://www.w3.org/2000/svg"><title><style>body{display:none}</style></title><rect width="10" height="10"/></svg>'
    const cleanedMermaid = sanitizeSvgMarkup(mermaidTitleStyle, {
      allowScopedStyleForId: 'pact-mermaid-2',
    })
    expect(cleanedMermaid).not.toBeNull()
    const mermaidHost = document.createElement('div')
    mermaidHost.innerHTML = cleanedMermaid!
    expect(mermaidHost.querySelector('style')).toBeNull()

    const cssAndDag = `
      <svg xmlns="http://www.w3.org/2000/svg">
        <defs>
          <g id="leaf"><rect width="4" height="4" style="mask: image-set('https://evil.example/a.png' 1x); /*x*/fill: url(https://evil.example/b)" /></g>
          <g id="lvl1"><use href="#leaf" /><use href="#leaf" /></g>
        </defs>
        <use id="chained" href="#lvl1" />
        <use id="direct" href="#leaf" />
      </svg>
    `
    const cleanedDag = sanitizeSvgMarkup(cssAndDag)
    expect(cleanedDag).not.toBeNull()
    const dagDoc = new DOMParser().parseFromString(cleanedDag!, 'image/svg+xml')
    expect(dagDoc.querySelector('#chained')).toBeNull()
    expect(dagDoc.querySelector('#direct')).not.toBeNull()
    expect(dagDoc.querySelector('rect')?.getAttribute('style')).toBeNull()
  })

  it('reconstructs mixed-case XML attributes canonically and isolates two SVGs with colliding IDs as standalone img documents', () => {
    const mixedCaseSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="20" height="20" STYLE="position: fixed; z-index: 9999; fill: red;" style="stroke: blue;" /></svg>'
    const cleaned = sanitizeSvgDocument(mixedCaseSvg, { theme: 'dark' })
    expect(cleaned).not.toBeNull()
    const htmlDoc = new DOMParser().parseFromString(cleaned!.markup, 'text/html')
    const rect = htmlDoc.querySelector('rect')!
    expect(rect.getAttribute('STYLE')).toBeNull()
    expect(rect.getAttribute('style')).toContain('fill: red')
    expect(rect.getAttribute('style')).toContain('stroke: blue')
    expect(rect.getAttribute('style')).not.toContain('position')
    expect(rect.getAttribute('style')).not.toContain('z-index')
    expect(cleaned!.markup).toContain('width="40"')
    expect(cleaned!.markup).toContain('height="40"')
    expect(cleaned!.markup).toContain('color: #f2f7fb')

    const dualMarkdown = [
      '```svg',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><title>Red Box</title><defs><linearGradient id="g"><stop offset="0%" stop-color="#f00"/></linearGradient></defs><rect width="32" height="32" fill="url(#g)"/></svg>',
      '```',
      '',
      '```svg',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><title>Blue Box</title><defs><linearGradient id="g"><stop offset="0%" stop-color="#00f"/></linearGradient></defs><rect width="32" height="32" fill="url(#g)"/></svg>',
      '```',
    ].join('\n')

    const { container } = render(
      <MessageMarkdown content={dualMarkdown} onOpenProjectFile={() => undefined} />,
    )
    // Rendered strictly as standalone image/svg+xml <img> documents with zero host DOM <svg> injection
    expect(container.querySelectorAll('[data-pact-svg-embed] svg')).toHaveLength(0)
    const imgs = [...container.querySelectorAll<HTMLImageElement>('[data-pact-svg-embed] img')]
    expect(imgs).toHaveLength(2)
    expect(imgs[0]?.alt).toBe('Red Box')
    expect(imgs[1]?.alt).toBe('Blue Box')
    expect(imgs[0]?.src).toMatch(/^data:image\/svg\+xml;charset=utf-8,/u)
    expect(decodeURIComponent(imgs[0]!.src)).toContain('#f00')
    expect(decodeURIComponent(imgs[0]!.src)).not.toContain('#00f')
    expect(decodeURIComponent(imgs[1]!.src)).toContain('#00f')
    expect(decodeURIComponent(imgs[1]!.src)).not.toContain('#f00')
  })

  it('ignores Object.prototype property names on untrusted SVG attributes without crashing React render', () => {
    const protoSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect constructor="1" toString="2" valueOf="3" width="12" height="12" fill="#0af" /></svg>'
    const doc = sanitizeSvgDocument(protoSvg, { theme: 'dark' })
    expect(doc).not.toBeNull()
    expect(doc!.markup).not.toContain('constructor')
    expect(doc!.markup).not.toContain('toString')
    expect(doc!.markup).not.toContain('valueOf')

    const { container } = render(
      <MessageMarkdown
        content={`\`\`\`svg\n${protoSvg}\n\`\`\``}
        onOpenProjectFile={() => undefined}
      />,
    )
    expect(container.querySelector('[data-pact-svg-embed] img')).not.toBeNull()
  })
})

describe('Declarative chart, KaTeX, Diff, GitHub Alerts, HTML links, and local images', () => {
  it('validates declarative chart JSON strictly', () => {
    const valid = parseDeclarativeChart(
      JSON.stringify({
        type: 'bar',
        title: 'Latency',
        unit: 'ms',
        data: [
          { label: 'P50', value: 12, color: '#67b1ff' },
          { label: 'P95', value: 45, color: 'javascript:alert(1)' },
        ],
      }),
    )
    expect(valid).toEqual({
      type: 'bar',
      title: 'Latency',
      unit: 'ms',
      data: [
        { label: 'P50', value: 12, color: '#67b1ff' },
        { label: 'P95', value: 45, color: undefined },
      ],
    })
    expect(parseDeclarativeChart('{"type":"unknown","data":[{"label":"a","value":1}]}')).toBeNull()
    expect(parseDeclarativeChart('{"type":"bar","data":[]}')).toBeNull()
    expect(parseDeclarativeChart('{not json')).toBeNull()
  })

  it('renders KaTeX math safely without breaking currency strings, code spans, or projection offsets', () => {
    expect(splitMathSegments('Total is $100 today.')).toBeNull()
    expect(splitMathSegments('Costs $5 and $10 respectively.')).toBeNull()
    expect(splitMathSegments('Escaped \\$x\\$ stays plain.')).toBeNull()
    const mixedCurrencyAndMath = splitMathSegments('Costs $100, see ($x$)')
    expect(mixedCurrencyAndMath?.filter((s) => s.kind === 'math')).toHaveLength(1)
    expect(mixedCurrencyAndMath?.find((s) => s.kind === 'math')).toMatchObject({ expr: 'x' })

    const md = [
      'Inline $E = mc^2$ and currency $100 and code `$x + y$`.',
      '',
      '$$\\sum_{i=1}^n i = \\frac{n(n+1)}{2}$$',
    ].join('\n')

    const { container } = render(
      <MessageMarkdown content={md} onOpenProjectFile={() => undefined} />,
    )
    expect(container.querySelectorAll('[data-pact-katex="inline"]')).toHaveLength(1)
    expect(container.querySelectorAll('[data-pact-katex="display"]')).toHaveLength(1)

    const inlineCode = container.querySelector('code')
    expect(inlineCode?.textContent).toBe('$x + y$')
    expect(inlineCode?.querySelector('[data-pact-katex]')).toBeNull()

    const projection = [...container.querySelectorAll<HTMLElement>('[data-pact-projection-start]')]
      .map((span) => span.textContent)
      .join('')
    expect(projection).toBe(markdownVisibleProjection(md))
  })

  it('colors diff fences and GitHub Alerts while preserving exact markdownVisibleProjection', () => {
    const md = [
      '> [!TIP]',
      '> Use `sandbox="allow-scripts"` only.',
      '',
      '```diff',
      '@@ -1,2 +1,2 @@',
      '-const old = 1',
      '+const next = 2',
      ' const keep = 3',
      '```',
    ].join('\n')

    const { container } = render(
      <MessageMarkdown content={md} onOpenProjectFile={() => undefined} />,
    )
    expect(container.querySelector('blockquote[data-pact-alert="tip"]')).not.toBeNull()
    expect(container.querySelector('[data-pact-diff-line="hunk"]')).not.toBeNull()
    expect(container.querySelector('[data-pact-diff-line="remove"]')).not.toBeNull()
    expect(container.querySelector('[data-pact-diff-line="add"]')).not.toBeNull()

    const projection = [...container.querySelectorAll<HTMLElement>('[data-pact-projection-start]')]
      .map((span) => span.textContent)
      .join('')
    expect(projection).toBe(markdownVisibleProjection(md))
  })

  it('opens workspace .html links directly without a redundant Preview button and blocks external image fetches', async () => {
    const onOpenProjectFile = vi.fn<(target: ProjectFileTarget) => void>()
    const readProjectImage = vi.fn<
      (input: { sessionId: string; path: string; literalPath?: boolean }) => Promise<{
        ok: true
        value: {
          sessionId: string
          relativePath: string
          mimeType: 'image/png'
          byteLength: number
          dataUrl: string
        }
      }>
    >(async () => ({
      ok: true,
      value: {
        sessionId: 'sess-1',
        relativePath: 'docs/ui.png',
        mimeType: 'image/png',
        byteLength: 68,
        dataUrl:
          'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      },
    }))
    Object.defineProperty(window, 'pact', {
      configurable: true,
      value: { readProjectImage },
    })

    const md = [
      'Open [mockup.html](docs/mockup.html) now.',
      '',
      '![External tracker](https://evil.example/pixel.png)',
      '',
      '![Workspace shot](docs/ui.png)',
    ].join('\n')

    const { container } = render(
      <RichPreviewContext.Provider value={TEST_PREVIEW_CTX}>
        <MessageMarkdown content={md} onOpenProjectFile={onOpenProjectFile} />
      </RichPreviewContext.Provider>,
    )

    // No redundant sibling Preview button; clicking the link directly opens the HTML file in preview
    expect(screen.queryByRole('button', { name: 'Preview' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'mockup.html' }))
    expect(onOpenProjectFile).toHaveBeenCalledExactlyOnceWith({
      path: 'docs/mockup.html',
    })

    // External image URL NEVER mounts an <img>; renders external <a> instead
    expect(container.querySelector('img[src*="evil.example"]')).toBeNull()
    expect(container.querySelector('a[href="https://evil.example/pixel.png"]')).not.toBeNull()

    // Local workspace PNG loads through readProjectImage bridge
    await waitFor(() => {
      expect(container.querySelector('img[alt="Workspace shot"]')).not.toBeNull()
    })
    expect(readProjectImage).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'sess-1',
      path: 'docs/ui.png',
      literalPath: true,
    })
  })

  it('queues >4 simultaneous local images through client concurrency gate + single-flight deduplication', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const tinyDataUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const readProjectImage = vi.fn<
      (input: { sessionId: string; path: string }) => Promise<
        | {
            ok: true
            value: {
              sessionId: string
              relativePath: string
              mimeType: 'image/png'
              byteLength: number
              dataUrl: string
            }
          }
        | { ok: false; error: { code: 'RUNTIME_UNAVAILABLE'; message: string } }
      >
    >(async ({ sessionId, path }) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      if (inFlight > 4) {
        inFlight -= 1
        return { ok: false, error: { code: 'RUNTIME_UNAVAILABLE', message: 'busy' } }
      }
      await new Promise((r) => setTimeout(r, 15))
      inFlight -= 1
      return {
        ok: true,
        value: {
          sessionId,
          relativePath: path,
          mimeType: 'image/png',
          byteLength: 68,
          dataUrl: tinyDataUrl,
        },
      }
    })
    Object.defineProperty(window, 'pact', {
      configurable: true,
      value: { readProjectImage },
    })

    const md = [
      '![Shot 1](docs/1.png)',
      '![Shot 2](docs/2.png)',
      '![Shot 3](docs/3.png)',
      '![Shot 4](docs/4.png)',
      '![Shot 5](docs/5.png)',
      '![Shot 1 Dup](docs/1.png)',
    ].join('\n\n')

    const { container } = render(
      <StrictMode>
        <RichPreviewContext.Provider value={TEST_PREVIEW_CTX}>
          <MessageMarkdown content={md} onOpenProjectFile={() => undefined} />
        </RichPreviewContext.Provider>
      </StrictMode>,
    )

    await waitFor(() => {
      expect(container.querySelectorAll('img')).toHaveLength(6)
    })
    expect(maxInFlight).toBeLessThanOrEqual(3)
    // 5 unique paths -> duplicate docs/1.png coalesced into single IPC call
    expect(readProjectImage).toHaveBeenCalledTimes(5)
  })

  it('reuses a dispatched in-flight IPC across unmount/remount, enforces queue bounds, and recovers on img decode error', async () => {
    const tinyDataUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=='
    const deferred = new Map<
      string,
      Array<
        (res: {
          ok: true
          value: {
            sessionId: string
            relativePath: string
            mimeType: 'image/png'
            byteLength: number
            dataUrl: string
          }
        }) => void
      >
    >()
    let activeCalls = 0
    let maxActiveCalls = 0
    const readProjectImage = vi.fn<
      (input: { sessionId: string; path: string }) => Promise<{
        ok: true
        value: {
          sessionId: string
          relativePath: string
          mimeType: 'image/png'
          byteLength: number
          dataUrl: string
        }
      }>
    >(({ path }) => {
      activeCalls += 1
      maxActiveCalls = Math.max(maxActiveCalls, activeCalls)
      return new Promise((resolve) => {
        const list = deferred.get(path) ?? []
        list.push((res) => {
          activeCalls -= 1
          resolve(res)
        })
        deferred.set(path, list)
      })
    })
    Object.defineProperty(window, 'pact', {
      configurable: true,
      value: { readProjectImage },
    })

    // 1. Dispatch IPC, unmount before settlement, remount -> must share the single in-flight IPC
    const firstMount = render(
      <RichPreviewContext.Provider value={TEST_PREVIEW_CTX}>
        <WorkspaceImageEmbed src="docs/remount.png" alt="Remount" />
      </RichPreviewContext.Provider>,
    )
    expect(readProjectImage).toHaveBeenCalledTimes(1)
    firstMount.unmount()

    const secondMount = render(
      <RichPreviewContext.Provider value={TEST_PREVIEW_CTX}>
        <WorkspaceImageEmbed src="docs/remount.png" alt="Remount" />
      </RichPreviewContext.Provider>,
    )
    expect(readProjectImage).toHaveBeenCalledTimes(1)
    deferred.get('docs/remount.png')!.shift()!({
      ok: true,
      value: {
        sessionId: 'sess-1',
        relativePath: 'docs/remount.png',
        mimeType: 'image/png',
        byteLength: 68,
        dataUrl: tinyDataUrl,
      },
    })
    await waitFor(() => {
      expect(secondMount.container.querySelector('img[alt="Remount"]')).not.toBeNull()
    })

    // 2. Decode failure clears cache and transitions to retryable error state
    fireEvent.error(secondMount.container.querySelector('img[alt="Remount"]')!)
    await waitFor(() => {
      expect(secondMount.getByRole('button', { name: 'Try again' })).not.toBeNull()
    })
    fireEvent.click(secondMount.getByRole('button', { name: 'Try again' }))
    expect(readProjectImage).toHaveBeenCalledTimes(2)
    deferred.get('docs/remount.png')!.shift()!({
      ok: true,
      value: {
        sessionId: 'sess-1',
        relativePath: 'docs/remount.png',
        mimeType: 'image/png',
        byteLength: 68,
        dataUrl: tinyDataUrl,
      },
    })
    await waitFor(() => {
      expect(secondMount.container.querySelector('img[alt="Remount"]')).not.toBeNull()
    })
    secondMount.unmount()

    // 3. Dual subscribers: versioned decode failure & retry share ONE fresh IPC without clobbering newer reads
    resetWorkspaceImageCacheForTests()
    readProjectImage.mockClear()
    const dualView = render(
      <RichPreviewContext.Provider value={TEST_PREVIEW_CTX}>
        <WorkspaceImageEmbed src="docs/shared.png" alt="Shared A" />
        <WorkspaceImageEmbed src="docs/shared.png" alt="Shared B" />
      </RichPreviewContext.Provider>,
    )
    expect(readProjectImage).toHaveBeenCalledTimes(1)
    deferred.get('docs/shared.png')!.shift()!({
      ok: true,
      value: {
        sessionId: 'sess-1',
        relativePath: 'docs/shared.png',
        mimeType: 'image/png',
        byteLength: 68,
        dataUrl: tinyDataUrl,
      },
    })
    await waitFor(() => {
      expect(dualView.container.querySelectorAll('img')).toHaveLength(2)
    })
    // Instance A fails decode and clicks Retry -> starts v2 IPC
    fireEvent.error(dualView.container.querySelector('img[alt="Shared A"]')!)
    await waitFor(() => {
      expect(dualView.getByRole('button', { name: 'Try again' })).not.toBeNull()
    })
    fireEvent.click(dualView.getByRole('button', { name: 'Try again' }))
    expect(readProjectImage).toHaveBeenCalledTimes(2)
    // Instance B now fails decode on stale v1 and clicks Retry -> MUST NOT invalidate v2 or start a 3rd IPC
    fireEvent.error(dualView.container.querySelector('img[alt="Shared B"]')!)
    await waitFor(() => {
      expect(dualView.getByRole('button', { name: 'Try again' })).not.toBeNull()
    })
    fireEvent.click(dualView.getByRole('button', { name: 'Try again' }))
    expect(readProjectImage).toHaveBeenCalledTimes(2)
    deferred.get('docs/shared.png')!.shift()!({
      ok: true,
      value: {
        sessionId: 'sess-1',
        relativePath: 'docs/shared.png',
        mimeType: 'image/png',
        byteLength: 68,
        dataUrl: tinyDataUrl,
      },
    })
    await waitFor(() => {
      expect(dualView.container.querySelectorAll('img')).toHaveLength(2)
    })
    dualView.unmount()

    // 4. Exceeding active (3) + MAX_PENDING_IMAGE_QUEUE defers excess reads with bounded waiters and O(1) wake-one
    resetWorkspaceImageCacheForTests()
    readProjectImage.mockClear()
    const totalImages = MAX_PENDING_IMAGE_QUEUE + 6
    const expectedDeferred = totalImages - 3 - MAX_PENDING_IMAGE_QUEUE
    const manyPaths = Array.from({ length: totalImages }, (_, idx) => `docs/many-${idx}.png`)
    const manyView = render(
      <RichPreviewContext.Provider value={TEST_PREVIEW_CTX}>
        {manyPaths.map((p, idx) => (
          <WorkspaceImageEmbed key={p} src={p} alt={`Many ${idx}`} />
        ))}
      </RichPreviewContext.Provider>,
    )
    expect(maxActiveCalls).toBeLessThanOrEqual(3)
    const initialStats = getWorkspaceImageSchedulerStatsForTests()
    expect(initialStats.deferred).toBe(expectedDeferred)
    expect(initialStats.deferred).toBeLessThanOrEqual(MAX_DEFERRED_IMAGE_WAITERS)

    // Drain batches as they arrive until every single image resolves
    for (let round = 0; round < totalImages + 5; round += 1) {
      let drained = false
      for (const [path, list] of deferred.entries()) {
        while (list.length > 0) {
          drained = true
          list.shift()!({
            ok: true,
            value: {
              sessionId: 'sess-1',
              relativePath: path,
              mimeType: 'image/png',
              byteLength: 68,
              dataUrl: tinyDataUrl,
            },
          })
        }
      }
      if (!drained) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Flush microtasks between simulated IPC settlements.
        await new Promise((r) => setTimeout(r, 5))
      } else {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Flush React state updates after each resolved batch.
        await new Promise((r) => setTimeout(r, 5))
      }
      if (manyView.container.querySelectorAll('img').length === totalImages) break
    }
    expect(manyView.container.querySelectorAll('img')).toHaveLength(totalImages)
    expect(maxActiveCalls).toBeLessThanOrEqual(3)
    expect(readProjectImage).toHaveBeenCalledTimes(totalImages)
    // Wake-one guarantees exactly one wake per deferred entry (zero O(N^2) broadcast).
    expect(getWorkspaceImageSchedulerStatsForTests().wakes).toBe(expectedDeferred)
  })

  it('preserves paginated tree-mode code blocks and data-pact-source-start alias spans without RichBlockFrame or offset drift', () => {
    const tree: CollaborationMarkdownNode = {
      type: 'root',
      children: [
        {
          type: 'element',
          tagName: 'p',
          children: [
            {
              type: 'element',
              tagName: 'span',
              properties: { 'data-pact-source-start': 0, 'data-pact-source-end': 12 },
              children: [{ type: 'text', value: 'Alias $x$' }],
            },
          ],
        },
        {
          type: 'element',
          tagName: 'pre',
          children: [
            {
              type: 'element',
              tagName: 'code',
              properties: { className: ['language-mermaid'] },
              children: [
                {
                  type: 'element',
                  tagName: 'span',
                  properties: { 'data-pact-projection-start': 12, 'data-pact-projection-end': 24 },
                  children: [{ type: 'text', value: 'graph LR\nA-->' }],
                },
              ],
            },
          ],
        },
        {
          type: 'element',
          tagName: 'pre',
          children: [
            {
              type: 'element',
              tagName: 'code',
              properties: { className: ['language-diff'] },
              children: [
                {
                  type: 'element',
                  tagName: 'span',
                  properties: { 'data-pact-source-start': 24, 'data-pact-source-end': 32 },
                  children: [{ type: 'text', value: '+aliased\n' }],
                },
              ],
            },
          ],
        },
      ],
    }

    const { container } = render(
      <MessageMarkdown content="" tree={tree} onOpenProjectFile={() => undefined} />,
    )
    expect(container.querySelector('[data-pact-rich-block]')).toBeNull()
    expect(container.querySelector('[data-pact-katex]')).toBeNull()
    expect(container.querySelector('[data-pact-diff-line]')).toBeNull()
    expect(container.querySelectorAll('[data-pact-source-start]')).toHaveLength(2)
    expect(container.querySelector('[data-pact-projection-start="12"]')?.textContent).toBe(
      'graph LR\nA-->',
    )
  })

  it('resets RichPreviewInspectorPanel back to Preview view when switching to a different payload', () => {
    const first = {
      kind: 'svg' as const,
      title: 'Badge A',
      code: '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
    }
    const second = {
      kind: 'svg' as const,
      title: 'Badge B',
      code: '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="5" cy="5" r="4"/></svg>',
    }
    const { container, rerender } = render(
      <RichPreviewInspectorPanel
        payload={first}
        expanded={false}
        onExpandedChange={() => undefined}
        onClose={() => undefined}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Code' }))
    expect(container.querySelector('pre')).not.toBeNull()

    rerender(
      <RichPreviewInspectorPanel
        payload={second}
        expanded={false}
        onExpandedChange={() => undefined}
        onClose={() => undefined}
      />,
    )
    expect(container.querySelector('[data-pact-svg-embed]')).not.toBeNull()
    expect(container.querySelector('pre')).toBeNull()
  })

  it('WorkspaceImageEmbed shares ONE IntersectionObserver across embeds, unmounts off-screen img, reloads on TTL expiry, and preserves active slots across clearWorkspaceImageCache', async () => {
    const tinyDataUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

    // 1. Single shared IntersectionObserver across 6 embeds + off-screen unmounts <img>
    let observerInstances = 0
    let observerCallback!: (entries: IntersectionObserverEntry[]) => void
    const observed = new Set<Element>()
    const originalIO = globalThis.IntersectionObserver
    class FakeIntersectionObserver {
      constructor(cb: (entries: IntersectionObserverEntry[]) => void) {
        observerInstances += 1
        observerCallback = cb
      }
      observe(el: Element): void {
        observed.add(el)
      }
      unobserve(el: Element): void {
        observed.delete(el)
      }
      disconnect(): void {
        observed.clear()
      }
    }
    Object.defineProperty(globalThis, 'IntersectionObserver', {
      configurable: true,
      writable: true,
      value: FakeIntersectionObserver,
    })

    const readProjectImage = vi.fn<
      (input: { sessionId: string; path: string }) => Promise<{
        ok: true
        value: {
          sessionId: string
          relativePath: string
          mimeType: 'image/png'
          byteLength: number
          dataUrl: string
        }
      }>
    >(async ({ sessionId, path }) => ({
      ok: true as const,
      value: {
        sessionId,
        relativePath: path,
        mimeType: 'image/png' as const,
        byteLength: 68,
        dataUrl: tinyDataUrl,
      },
    }))
    Object.defineProperty(window, 'pact', {
      configurable: true,
      value: { readProjectImage },
    })

    try {
      let now = Date.now()
      vi.spyOn(Date, 'now').mockImplementation(() => now)
      const view = render(
        <RichPreviewContext.Provider value={TEST_PREVIEW_CTX}>
          {Array.from({ length: 6 }, (_, i) => (
            <WorkspaceImageEmbed key={i} src={`docs/io-${i}.png`} alt={`IO ${i}`} />
          ))}
        </RichPreviewContext.Provider>,
      )
      expect(observerInstances).toBe(1)
      expect(getWorkspaceImageSchedulerStatsForTests().observedElements).toBe(6)
      // Initially off-screen -> 0 bridge reads
      expect(readProjectImage).toHaveBeenCalledTimes(0)

      // Bring first embed into viewport -> loads 1 image
      const firstEl = [...observed][0]!
      observerCallback([
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal IntersectionObserverEntry test double.
        { target: firstEl, isIntersecting: true } as IntersectionObserverEntry,
      ])
      await waitFor(() => {
        expect(view.container.querySelectorAll('img')).toHaveLength(1)
      })
      expect(readProjectImage).toHaveBeenCalledTimes(1)

      // Scroll first embed back off-screen -> unmounts <img> to release decoded bitmap
      observerCallback([
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal IntersectionObserverEntry test double.
        { target: firstEl, isIntersecting: false } as IntersectionObserverEntry,
      ])
      await waitFor(() => {
        expect(view.container.querySelectorAll('img')).toHaveLength(0)
      })

      // Bring back on-screen, then advance clock past 30s TTL -> clicking expired embed reloads cleanly
      observerCallback([
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal IntersectionObserverEntry test double.
        { target: firstEl, isIntersecting: true } as IntersectionObserverEntry,
      ])
      await waitFor(() => {
        expect(view.container.querySelectorAll('img')).toHaveLength(1)
      })
      now += 60_000
      fireEvent.click(view.container.querySelector('button')!)
      await waitFor(() => {
        expect(readProjectImage.mock.calls.length).toBeGreaterThanOrEqual(2)
      })
      view.unmount()
    } finally {
      Object.defineProperty(globalThis, 'IntersectionObserver', {
        configurable: true,
        writable: true,
        value: originalIO,
      })
    }

    // 2. clearWorkspaceImageCache clears deferredWaiters BEFORE pendingQueue and retains physical activeClientReads
    resetWorkspaceImageCacheForTests()
    const pendingResolvers: Array<() => void> = []
    const slowRead = vi.fn<
      (input: { sessionId: string; path: string }) => Promise<{
        ok: true
        value: {
          sessionId: string
          relativePath: string
          mimeType: 'image/png'
          byteLength: number
          dataUrl: string
        }
      }>
    >(
      ({ sessionId, path }) =>
        new Promise<{
          ok: true
          value: {
            sessionId: string
            relativePath: string
            mimeType: 'image/png'
            byteLength: number
            dataUrl: string
          }
        }>((resolve) => {
          pendingResolvers.push(() =>
            resolve({
              ok: true,
              value: {
                sessionId,
                relativePath: path,
                mimeType: 'image/png',
                byteLength: 68,
                dataUrl: tinyDataUrl,
              },
            }),
          )
        }),
    )
    Object.defineProperty(window, 'pact', {
      configurable: true,
      value: { readProjectImage: slowRead },
    })
    const total = MAX_PENDING_IMAGE_QUEUE + 5
    const hostView = render(
      <RichPreviewContext.Provider value={TEST_PREVIEW_CTX}>
        {Array.from({ length: total }, (_, i) => (
          <WorkspaceImageEmbed key={i} src={`docs/host-a-${i}.png`} alt={`HostA ${i}`} />
        ))}
      </RichPreviewContext.Provider>,
    )
    expect(getWorkspaceImageSchedulerStatsForTests().active).toBe(3)
    expect(getWorkspaceImageSchedulerStatsForTests().deferred).toBe(2)

    // Host switch calls clearWorkspaceImageCache: deferred & queued drop to 0, zero new IPCs dispatched,
    // and physical activeClientReads stays at 3 until the old host's in-flight calls settle!
    const callsBeforeClear = slowRead.mock.calls.length
    clearWorkspaceImageCache()
    expect(getWorkspaceImageSchedulerStatsForTests().deferred).toBe(0)
    expect(getWorkspaceImageSchedulerStatsForTests().queued).toBe(0)
    expect(getWorkspaceImageSchedulerStatsForTests().active).toBe(3)
    expect(slowRead).toHaveBeenCalledTimes(callsBeforeClear)

    for (const finish of pendingResolvers.splice(0)) finish()
    await waitFor(() => {
      expect(getWorkspaceImageSchedulerStatsForTests().active).toBe(0)
    })
    hostView.unmount()
  })
})
