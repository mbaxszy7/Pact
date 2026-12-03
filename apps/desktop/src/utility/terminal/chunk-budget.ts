export function clampUtf16BoundaryLeft(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return Math.max(0, Math.min(text.length, index))
  const prev = text.charCodeAt(index - 1)
  const curr = text.charCodeAt(index)
  if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
    return index - 1
  }
  return index
}

export function measureJsonBytes(sample: unknown): number {
  return Buffer.byteLength(JSON.stringify(sample), 'utf8')
}

export interface TerminalBudgetSlice {
  slice: string
  nextOffset: number
  utf8Bytes: number
}

/**
 * Single-pass O(N) UTF-16 splitter that enforces exact JSON-serialized UTF-8 byte limits
 * (accounting for ECMA-262 / V8 escaping of control characters like ANSI ESC `\u001b` and
 * lone surrogates `\udxxx`) as well as raw UTF-8 byte limits without calling `JSON.stringify`
 * inside a binary-search loop.
 *
 * `envelopeOverheadBytes` must be the exact (or conservative upper-bound) UTF-8 byte length
 * of the JSON-serialized envelope with an empty string `""` in the payload field.
 * Callers must ensure `maxJsonBytes - envelopeOverheadBytes >= 6` and `maxRawUtf8Bytes >= 4`
 * (the worst-case size of a single JSON-escaped code unit or UTF-8 surrogate pair); under
 * smaller caller budgets, the first code point is still emitted intact to guarantee forward
 * progress without splitting a valid UTF-16 surrogate pair.
 */
export function splitUtf16ByBudgets(
  text: string,
  startOffset: number,
  envelopeOverheadBytes: number,
  maxJsonBytes: number,
  maxRawUtf8Bytes?: number,
): TerminalBudgetSlice {
  const len = text.length
  if (startOffset >= len) {
    return { slice: '', nextOffset: len, utf8Bytes: 0 }
  }

  const maxInnerJsonBytes = Math.max(0, maxJsonBytes - envelopeOverheadBytes)
  const rawLimit = maxRawUtf8Bytes ?? Number.POSITIVE_INFINITY

  let cursor = startOffset
  let jsonUsed = 0
  let utf8Used = 0

  while (cursor < len) {
    const code = text.charCodeAt(cursor)
    let step = 1
    let charJsonBytes: number
    let charUtf8Bytes: number

    if (code < 0x80) {
      charUtf8Bytes = 1
      if (code === 0x22 || code === 0x5c) {
        // '"' or '\\' -> '\"' or '\\\\'
        charJsonBytes = 2
      } else if (code < 0x20) {
        // '\b', '\t', '\n', '\f', '\r' -> 2 bytes; all other C0 controls (incl. ESC 0x1b) -> '\u00xx' (6 bytes)
        charJsonBytes =
          code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d ? 2 : 6
      } else {
        charJsonBytes = 1
      }
    } else if (code < 0x800) {
      charUtf8Bytes = 2
      charJsonBytes = 2
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (cursor + 1 < len) {
        const low = text.charCodeAt(cursor + 1)
        if (low >= 0xdc00 && low <= 0xdfff) {
          step = 2
          charUtf8Bytes = 4
          charJsonBytes = 4
        } else {
          // Lone high surrogate: UTF-8 encodes U+FFFD (3 B); V8 JSON.stringify emits \udxxx (6 B)
          charUtf8Bytes = 3
          charJsonBytes = 6
        }
      } else {
        charUtf8Bytes = 3
        charJsonBytes = 6
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // Lone low surrogate: UTF-8 encodes U+FFFD (3 B); V8 JSON.stringify emits \udxxx (6 B)
      charUtf8Bytes = 3
      charJsonBytes = 6
    } else {
      charUtf8Bytes = 3
      charJsonBytes = 3
    }

    if (
      cursor > startOffset &&
      (jsonUsed + charJsonBytes > maxInnerJsonBytes || utf8Used + charUtf8Bytes > rawLimit)
    ) {
      break
    }

    jsonUsed += charJsonBytes
    utf8Used += charUtf8Bytes
    cursor += step
  }

  return {
    slice: text.slice(startOffset, cursor),
    nextOffset: cursor,
    utf8Bytes: utf8Used,
  }
}
