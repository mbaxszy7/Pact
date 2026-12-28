import { renderToString } from 'katex'
// oxlint-disable-next-line import/no-unassigned-import -- Offline bundled KaTeX styles & local fonts.
import 'katex/dist/katex.min.css'

import { ScrollArea } from '../../ui/ScrollArea'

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

function renderKatexHtml(expr: string, displayMode: boolean): string {
  return renderToString(expr, {
    displayMode,
    throwOnError: false,
    strict: 'ignore',
    trust: false,
    maxSize: 10,
    maxExpand: 100,
    output: 'htmlAndMathml',
  })
}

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

    const html = renderKatexHtml(segment.expr, segment.displayMode)
    const content = (
      <>
        {projectionStart !== undefined ? (
          <span
            className="sr-only"
            data-pact-projection-start={projectionStart + segment.start}
            data-pact-projection-end={projectionStart + segment.end}
          >
            {segment.raw}
          </span>
        ) : null}
        <span
          aria-hidden="true"
          // Offline KaTeX with trust: false (no raw HTML or javascript: links allowed).
          dangerouslySetInnerHTML={{ __html: html }}
        />
      </>
    )
    if (segment.displayMode) {
      return (
        <ScrollArea
          key={`m-${segment.start}`}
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
      <span
        key={`m-${segment.start}`}
        className="inline-block align-baseline"
        data-pact-katex="inline"
      >
        {content}
      </span>
    )
  })
}
