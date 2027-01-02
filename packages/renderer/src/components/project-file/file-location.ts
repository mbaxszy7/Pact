export interface FileLocation {
  lineStart: number
  lineEnd?: number | undefined
  startColumn?: number | undefined
  endColumn?: number | undefined
}

export interface ResolvedFileLocation {
  lineStart: number
  lineEnd: number
  startColumn: number
  endColumn: number
}

// Reserve >= 2 monospace chars (~16px in code view, ~12px in diff view after 4px right padding)
// to the left of right-aligned line numbers so multi-digit line numbers never press against the edge.
const MIN_CODE_LINE_NUMBER_CHARS = 4
const CODE_LINE_NUMBER_LEFT_PAD_CHARS = 2

export function computeCodeLineNumbersMinChars(lineCount: number): number {
  const digits = String(Math.max(1, Math.trunc(lineCount))).length
  return Math.max(MIN_CODE_LINE_NUMBER_CHARS, digits + CODE_LINE_NUMBER_LEFT_PAD_CHARS)
}

export function resolveFileLocation(
  location: FileLocation | undefined,
  lineCount: number,
  maxColumn: (lineNumber: number) => number,
): ResolvedFileLocation | undefined {
  if (!location || lineCount < 1) return undefined
  const lineStart = Math.min(Math.max(Math.trunc(location.lineStart), 1), lineCount)
  const lineEnd = Math.min(
    Math.max(Math.trunc(location.lineEnd ?? lineStart), lineStart),
    lineCount,
  )
  const startColumn = Math.min(
    Math.max(Math.trunc(location.startColumn ?? 1), 1),
    maxColumn(lineStart),
  )
  const defaultEndColumn =
    location.startColumn !== undefined && lineEnd === lineStart ? startColumn : maxColumn(lineEnd)
  const endColumn = Math.min(
    Math.max(Math.trunc(location.endColumn ?? defaultEndColumn), 1),
    maxColumn(lineEnd),
  )
  return {
    lineStart,
    lineEnd,
    startColumn,
    endColumn: lineEnd === lineStart ? Math.max(endColumn, startColumn) : endColumn,
  }
}
