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
  HTML_SANDBOX_CSP,
  HTML_SANDBOX_MAX_HEIGHT,
  HTML_SANDBOX_MIN_HEIGHT,
  isFullHtmlDocument,
  parseEmbedHeightMessage,
} from './html-sandbox'
import {
  acquireHtmlIframeSlot,
  activeHtmlIframeCount,
  MAX_ACTIVE_HTML_IFRAMES,
  releaseHtmlIframeSlot,
  setHtmlIframeSlotVisibility,
} from './iframe-viewport-pool'
import { splitMathSegments } from './KatexMath'
import { MAX_RICH_PAYLOAD_BYTES, RichPreviewContext } from './rich-media-types'
import { RichPreviewInspectorPanel } from './RichPreviewInspectorPanel'
import { sanitizeSvgMarkup } from './svg-sanitizer'
import { resetWorkspaceImageCacheForTests } from './WorkspaceImageEmbed'

const TEST_PREVIEW_CTX = { sessionId: 'sess-1' }
const TEST_NONCE = 'a'.repeat(16)
const OTHER_NONCE = 'b'.repeat(16)

afterEach(() => {
  cleanup()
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

  it('never mounts iframe while streaming, mounts strict allow-scripts sandbox once complete, and degrades >256 KiB', async () => {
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

  it('adds one-click Preview button next to workspace .html links and blocks external image fetches', async () => {
    const onOpenProjectFile = vi.fn<(target: ProjectFileTarget) => void>()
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

    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(onOpenProjectFile).toHaveBeenCalledExactlyOnceWith({
      path: 'docs/mockup.html',
      initialView: 'preview',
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
})
