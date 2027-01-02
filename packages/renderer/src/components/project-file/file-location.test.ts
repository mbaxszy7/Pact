import { describe, expect, it } from 'vitest'

import { computeCodeLineNumbersMinChars, resolveFileLocation } from './file-location'

const maxColumn = (line: number): number => (line === 1 ? 6 : 3)

describe('file location Interface', () => {
  it('keeps a linked line range and UTF-16 column positions for either viewer', () => {
    expect(
      resolveFileLocation({ lineStart: 1, lineEnd: 2, startColumn: 2, endColumn: 3 }, 2, maxColumn),
    ).toEqual({ lineStart: 1, lineEnd: 2, startColumn: 2, endColumn: 3 })
  })

  it('clamps stale positions instead of asking a viewer to reveal a nonexistent line', () => {
    expect(
      resolveFileLocation(
        { lineStart: 2, lineEnd: 9, startColumn: 99, endColumn: 99 },
        2,
        maxColumn,
      ),
    ).toEqual({ lineStart: 2, lineEnd: 2, startColumn: 3, endColumn: 3 })
    expect(resolveFileLocation({ lineStart: 1 }, 0, maxColumn)).toBeUndefined()
  })

  it('R10: collapses single-line point jumps to a caret while preserving line-only and explicit ranges', () => {
    // Point jump (e.g. Go to Definition, Quick Open, Go Back cursor restore) must NOT highlight to EOL
    expect(resolveFileLocation({ lineStart: 1, startColumn: 4 }, 2, maxColumn)).toEqual({
      lineStart: 1,
      lineEnd: 1,
      startColumn: 4,
      endColumn: 4,
    })
    expect(resolveFileLocation({ lineStart: 1, lineEnd: 1, startColumn: 4 }, 2, maxColumn)).toEqual(
      {
        lineStart: 1,
        lineEnd: 1,
        startColumn: 4,
        endColumn: 4,
      },
    )
    // Line-only anchor still highlights the full line
    expect(resolveFileLocation({ lineStart: 1 }, 2, maxColumn)).toEqual({
      lineStart: 1,
      lineEnd: 1,
      startColumn: 1,
      endColumn: 6,
    })
    // Explicit range (e.g. search hit) preserves exact startColumn..endColumn
    expect(
      resolveFileLocation({ lineStart: 1, lineEnd: 1, startColumn: 2, endColumn: 5 }, 2, maxColumn),
    ).toEqual({
      lineStart: 1,
      lineEnd: 1,
      startColumn: 2,
      endColumn: 5,
    })
  })

  it('reserves at least two leading monospace characters for multi-digit line numbers', () => {
    expect(computeCodeLineNumbersMinChars(0)).toBe(4)
    expect(computeCodeLineNumbersMinChars(1)).toBe(4)
    expect(computeCodeLineNumbersMinChars(9)).toBe(4)
    expect(computeCodeLineNumbersMinChars(10)).toBe(4)
    expect(computeCodeLineNumbersMinChars(99)).toBe(4)
    expect(computeCodeLineNumbersMinChars(100)).toBe(5)
    expect(computeCodeLineNumbersMinChars(999)).toBe(5)
    expect(computeCodeLineNumbersMinChars(1000)).toBe(6)
    expect(computeCodeLineNumbersMinChars(1230)).toBe(6)
    expect(computeCodeLineNumbersMinChars(10_000)).toBe(7)
  })
})
