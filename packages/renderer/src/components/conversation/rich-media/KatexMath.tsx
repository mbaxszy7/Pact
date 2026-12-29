import { memo, useEffect, useState } from 'react'

import { ScrollArea } from '../../ui/ScrollArea'

type KatexRenderToString = (
  tex: string,
  options: {
    displayMode: boolean
    throwOnError: boolean
    strict: 'ignore'
    trust: boolean
    maxSize: number
    maxExpand: number
    output: 'htmlAndMathml'
  },
) => string

const MAX_KATEX_HTML_CACHE = 256
const katexHtmlCache = new Map<string, string>()

let loadedKatexRender: KatexRenderToString | null = null
let katexLoadPromise: Promise<KatexRenderToString | null> | null = null

function loadKatexModule(): Promise<KatexRenderToString | null> {
  if (loadedKatexRender) return Promise.resolve(loadedKatexRender)
  katexLoadPromise ??= Promise.all([import('katex'), import('katex/dist/katex.min.css')])
    .then(([katexMod]) => {
      loadedKatexRender = katexMod.renderToString
      return loadedKatexRender
    })
    .catch(() => {
      katexLoadPromise = null
      return null
    })
  return katexLoadPromise
}

export function isKatexLoaded(): boolean {
  return loadedKatexRender !== null
}

export function preloadKatex(): Promise<void> {
  return loadKatexModule().then(() => undefined)
}

export type MathSegment =
  | { kind: 'text'; value: string; start: number; end: number }
  | { kind: 'math'; displayMode: boolean; expr: string; raw: string; start: number; end: number }

/**
 * Splits a plain text string into text and KaTeX math segments (`$$...$$` and `$...$`),
 * while strictly ignoring escaped `\$` and ordinary currency amounts like `$100` or `$5 and $10`.
 */
export function splitMathSegments(text: string): MathSegment[] | null {
  if (!text.includes('$')) return null

  const segments: MathSegment[] = []
  let cursor = 0
  let index = 0
  let foundMath = false

  const pushText = (end: number): void => {
    if (end <= cursor) return
    segments.push({ kind: 'text', value: text.slice(cursor, end), start: cursor, end })
    cursor = end
  }

  while (index < text.length) {
    if (text[index] === '\\' && text[index + 1] === '$') {
      index += 2
      continue
    }
    if (text[index] !== '$') {
      index += 1
      continue
    }

    // Display math: $$...$$
    if (text[index + 1] === '$') {
      let close = text.indexOf('$$', index + 2)
      while (close > 0 && text[close - 1] === '\\') {
        close = text.indexOf('$$', close + 2)
      }
      if (close > index + 2) {
        const expr = text.slice(index + 2, close).trim()
        if (expr.length > 0) {
          pushText(index)
          const end = close + 2
          segments.push({
            kind: 'math',
            displayMode: true,
            expr,
            raw: text.slice(index, end),
            start: index,
            end,
          })
          foundMath = true
          cursor = end
          index = end
          continue
        }
      }
      index += 2
      continue
    }

    // Inline math: $...$ (single line, no leading/trailing space, not followed by a digit)
    const nextChar = text[index + 1]
    if (!nextChar || /\s/u.test(nextChar) || nextChar === '$') {
      index += 1
      continue
    }

    let close = index + 1
    let matchedEnd = -1
    while (close < text.length) {
      const ch = text[close]
      if (ch === '\n') break
      if (ch === '\\') {
        close += 2
        continue
      }
      if (ch === '$') {
        const prevChar = text[close - 1]
        const afterChar = text[close + 1]
        if (prevChar && !/\s/u.test(prevChar) && (!afterChar || !/[0-9A-Za-z]/u.test(afterChar))) {
          const candidate = text.slice(index + 1, close)
          // Avoid treating currency phrases like "$5 and $10" or "$100, see ($x$)" as math.
          if (!/^\d+(?:[.,]\d+)?[,;:]?\s+/u.test(candidate)) {
            matchedEnd = close + 1
          }
        }
        break
      }
      close += 1
    }

    if (matchedEnd > index + 2) {
      const expr = text.slice(index + 1, matchedEnd - 1)
      pushText(index)
      segments.push({
        kind: 'math',
        displayMode: false,
        expr,
        raw: text.slice(index, matchedEnd),
        start: index,
        end: matchedEnd,
      })
      foundMath = true
      cursor = matchedEnd
      index = matchedEnd
      continue
    }

    index += 1
  }

  if (!foundMath) return null
  pushText(text.length)
  return segments
}

function renderKatexHtmlCached(
  renderToString: KatexRenderToString,
  expr: string,
  displayMode: boolean,
): string {
  const key = `${displayMode ? 'D' : 'I'}\0${expr}`
  const cached = katexHtmlCache.get(key)
  if (cached !== undefined) {
    katexHtmlCache.delete(key)
    katexHtmlCache.set(key, cached)
    return cached
  }
  const html = renderToString(expr, {
    displayMode,
    throwOnError: false,
    strict: 'ignore',
    trust: false,
    maxSize: 10,
    maxExpand: 100,
    output: 'htmlAndMathml',
  })
  if (katexHtmlCache.size >= MAX_KATEX_HTML_CACHE) {
    const oldest = katexHtmlCache.keys().next().value
    if (oldest !== undefined) katexHtmlCache.delete(oldest)
  }
  katexHtmlCache.set(key, html)
  return html
}

const KatexFormula = memo(function KatexFormula({
  expr,
  displayMode,
  raw,
  projectionStart,
  projectionEnd,
}: {
  readonly expr: string
  readonly displayMode: boolean
  readonly raw: string
  readonly projectionStart: number | undefined
  readonly projectionEnd: number | undefined
}): React.JSX.Element {
  const [renderer, setRenderer] = useState<KatexRenderToString | null>(() => loadedKatexRender)

  useEffect(() => {
    if (renderer) return undefined
    let active = true
    void loadKatexModule().then((fn) => {
      if (active && fn) setRenderer(() => fn)
      return undefined
    })
    return () => {
      active = false
    }
  }, [renderer])

  const html = renderer ? renderKatexHtmlCached(renderer, expr, displayMode) : null
  const content = html ? (
    <>
      {projectionStart !== undefined && projectionEnd !== undefined ? (
        <span
          className="sr-only"
          data-pact-projection-start={projectionStart}
          data-pact-projection-end={projectionEnd}
        >
          {raw}
        </span>
      ) : null}
      <span
        aria-hidden="true"
        // Offline KaTeX with trust: false (no raw HTML or javascript: links allowed).
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </>
  ) : displayMode ? (
    <>
      {projectionStart !== undefined && projectionEnd !== undefined ? (
        <span
          className="sr-only"
          data-pact-projection-start={projectionStart}
          data-pact-projection-end={projectionEnd}
        >
          {raw}
        </span>
      ) : null}
      <span
        aria-hidden="true"
        className="pact-skeleton-shimmer inline-flex min-h-[3.25rem] w-full max-w-md items-center justify-center rounded-control px-4 font-mono text-[0.88em] text-tertiary"
      >
        {raw}
      </span>
    </>
  ) : projectionStart !== undefined && projectionEnd !== undefined ? (
    <span
      className="font-mono text-[0.92em]"
      data-pact-projection-start={projectionStart}
      data-pact-projection-end={projectionEnd}
    >
      {raw}
    </span>
  ) : (
    <span className="font-mono text-[0.92em]">{raw}</span>
  )

  if (displayMode) {
    return (
      <ScrollArea
        hostAs="span"
        as="span"
        axis="x"
        inset="compact"
        className="my-2 flex w-full"
        viewportClassName="block text-center"
        data-pact-katex="display"
      >
        {content}
      </ScrollArea>
    )
  }
  return (
    <span className="inline-block align-baseline" data-pact-katex="inline">
      {content}
    </span>
  )
})

export function renderTextWithKatex(
  text: string,
  projectionStart: number | undefined,
): React.ReactNode | null {
  const segments = splitMathSegments(text)
  if (!segments) return null

  return segments.map((segment) => {
    if (segment.kind === 'text') {
      if (projectionStart !== undefined) {
        return (
          <span
            key={`t-${segment.start}`}
            data-pact-projection-start={projectionStart + segment.start}
            data-pact-projection-end={projectionStart + segment.end}
          >
            {segment.value}
          </span>
        )
      }
      return <span key={`t-${segment.start}`}>{segment.value}</span>
    }

    return (
      <KatexFormula
        key={`m-${segment.start}`}
        expr={segment.expr}
        displayMode={segment.displayMode}
        raw={segment.raw}
        projectionStart={
          projectionStart !== undefined ? projectionStart + segment.start : undefined
        }
        projectionEnd={projectionStart !== undefined ? projectionStart + segment.end : undefined}
      />
    )
  })
}
