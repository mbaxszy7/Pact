import { describe, expect, it } from 'vitest'

import { MAX_TERMINAL_OUTPUT_CHUNK_BYTES } from '@pact/contracts'

import { clampUtf16BoundaryLeft, measureJsonBytes, splitUtf16ByBudgets } from './chunk-budget.js'

const MAX_JSON_EVENT_PAYLOAD_BYTES = 34 * 1024

function buildOutputEnvelope(data: string) {
  return {
    terminalId: '00000000-0000-4000-8000-000000000001',
    projectId: '00000000-0000-4000-8000-000000000002',
    seq: 999999,
    previousSeq: 999998,
    utf8Bytes: Buffer.byteLength(data, 'utf8'),
    data,
  }
}

describe('splitUtf16ByBudgets (O(N) terminal chunk budgeter)', () => {
  it('matches exact JSON and UTF-8 byte lengths across ASCII, ANSI escapes, CJK, emoji, and lone surrogates', () => {
    const sample =
      '\u001b[38;5;196m"quote"\\slash\b\t\n\f\r\u0000\u001f' +
      'ASCII café Σ 中文测试 🚀👨‍👩‍👧‍👦 ' +
      '\ud800lone-high\udc00lone-low\ud83d'
    const repeated = sample.repeat(400)

    const overhead = measureJsonBytes({
      ...buildOutputEnvelope(''),
      utf8Bytes: MAX_TERMINAL_OUTPUT_CHUNK_BYTES,
    })

    let offset = 0
    let reassembled = ''
    let chunkCount = 0

    while (offset < repeated.length) {
      const { slice, nextOffset, utf8Bytes } = splitUtf16ByBudgets(
        repeated,
        offset,
        overhead,
        MAX_JSON_EVENT_PAYLOAD_BYTES,
        MAX_TERMINAL_OUTPUT_CHUNK_BYTES,
      )
      expect(nextOffset).toBeGreaterThan(offset)
      expect(utf8Bytes).toBe(Buffer.byteLength(slice, 'utf8'))
      expect(utf8Bytes).toBeLessThanOrEqual(MAX_TERMINAL_OUTPUT_CHUNK_BYTES)
      expect(measureJsonBytes(buildOutputEnvelope(slice))).toBeLessThanOrEqual(
        MAX_JSON_EVENT_PAYLOAD_BYTES,
      )

      // Never split a valid UTF-16 surrogate pair across chunk boundaries.
      const lastCode = slice.charCodeAt(slice.length - 1)
      const nextCode = nextOffset < repeated.length ? repeated.charCodeAt(nextOffset) : 0
      const splitPair =
        nextOffset < repeated.length &&
        lastCode >= 0xd800 &&
        lastCode <= 0xdbff &&
        nextCode >= 0xdc00 &&
        nextCode <= 0xdfff
      expect(splitPair).toBe(false)

      reassembled += slice
      offset = nextOffset
      chunkCount += 1
    }

    expect(chunkCount).toBeGreaterThan(1)
    expect(reassembled).toBe(repeated)
  })

  it('keeps high-density ANSI ESC streams within JSON budget even when raw UTF-8 is much smaller', () => {
    // Each ESC (\u001b) is 1 byte raw UTF-8 but 6 bytes in JSON ("\u001b").
    const ansiFlood = '\u001b[31mX'.repeat(4000)
    const overhead = measureJsonBytes({
      ...buildOutputEnvelope(''),
      utf8Bytes: MAX_TERMINAL_OUTPUT_CHUNK_BYTES,
    })

    const { slice, nextOffset, utf8Bytes } = splitUtf16ByBudgets(
      ansiFlood,
      0,
      overhead,
      MAX_JSON_EVENT_PAYLOAD_BYTES,
      MAX_TERMINAL_OUTPUT_CHUNK_BYTES,
    )

    expect(nextOffset).toBeLessThan(ansiFlood.length)
    expect(utf8Bytes).toBe(Buffer.byteLength(slice, 'utf8'))
    expect(measureJsonBytes(buildOutputEnvelope(slice))).toBeLessThanOrEqual(
      MAX_JSON_EVENT_PAYLOAD_BYTES,
    )
    // Should pack close to the JSON budget (within 1 code point of full).
    expect(measureJsonBytes(buildOutputEnvelope(slice))).toBeGreaterThan(
      MAX_JSON_EVENT_PAYLOAD_BYTES - 32,
    )
  })

  it('always makes forward progress on tiny budgets and aligns surrogate boundaries', () => {
    const emoji = '🚀A'
    expect(clampUtf16BoundaryLeft(emoji, 1)).toBe(0)
    expect(clampUtf16BoundaryLeft(emoji, 2)).toBe(2)

    const { slice, nextOffset, utf8Bytes } = splitUtf16ByBudgets(emoji, 0, 100, 100, 1)
    expect(slice).toBe('🚀')
    expect(nextOffset).toBe(2)
    expect(utf8Bytes).toBe(4)
  })
})
