import * as monaco from 'monaco-editor/editor/editor.api.js'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import type {
  CodeTrail,
  CodeTrailStep,
  ProjectFile,
  WorkspaceChangeFilePreview,
  WorkspaceFileChange,
  WorkspaceSymbolDefinitionCandidate,
} from '@pact/contracts'

import {
  EMPTY_PREVIEW_CACHE,
  lookupPreviewCache,
  measurePreviewRecordBytes,
  prefetchCodeTrailStepPreview,
  readDiffPreviewSides,
  readProjectFileSerialized,
  upsertPreviewCache,
  type BoundedPreviewCache,
  type CodeReviewScope,
} from '../../app/useCodeReviewWorkbench'
import { projectFileLanguage } from '../project-file/project-file-language'
import { loadProjectFileLanguage } from '../project-file/project-file-language-loader'

export interface NormalizedDiffHunk {
  readonly index: number
  readonly hunkKey: string
  readonly occurrenceOrdinal: number
  readonly origStartLine: number
  readonly origLineCount: number
  readonly modStartLine: number
  readonly modLineCount: number
  readonly anchorLine: number
  readonly hunkBeforeSha256: string
  readonly hunkAfterSha256: string
}

export interface OverlayZoneLayout {
  readonly id: string
  readonly top: number
  readonly height: number
  readonly visible: boolean
}

export interface CodeReviewSymbolJumpTrigger {
  readonly symbol: string
  readonly moduleSpecifier?: string | undefined
  readonly sourceSide?: 'primary' | 'secondary' | undefined
  readonly sourcePath?: string | undefined
  readonly line: number
  readonly column: number
  readonly clientX: number
  readonly clientY: number
  readonly localCandidates: WorkspaceSymbolDefinitionCandidate[]
  readonly importHints: string[]
}

const utf8Encoder = new TextEncoder()
const EMPTY_BYTES_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const HUNK_HASH_BATCH_SIZE = 16
const OVERLAY_VIEWPORT_OVERSCAN_PX = 160
const OFFSCREEN_ZONE_TOP = -100_000

/**
 * Computes Monaco `ITextModel`-aligned 1-based UTF-8 line byte-offset ranges matching
 * backend `computeRawLineByteRanges` (`N >= 1`, including trailing empty line after `\n`).
 */
export function computeUtf8LineByteRanges(
  bytes: Uint8Array,
): Array<{ start: number; contentEnd: number; end: number }> {
  if (bytes.length === 0) return [{ start: 0, contentEnd: 0, end: 0 }]
  const ranges: Array<{ start: number; contentEnd: number; end: number }> = []
  let lineStart = 0
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i]
    if (byte === 0x0a) {
      ranges.push({ start: lineStart, contentEnd: i, end: i + 1 })
      lineStart = i + 1
    } else if (byte === 0x0d) {
      if (i + 1 < bytes.length && bytes[i + 1] === 0x0a) {
        ranges.push({ start: lineStart, contentEnd: i, end: i + 2 })
        lineStart = i + 2
        i += 1
      } else {
        ranges.push({ start: lineStart, contentEnd: i, end: i + 1 })
        lineStart = i + 1
      }
    }
  }
  ranges.push({ start: lineStart, contentEnd: bytes.length, end: bytes.length })
  return ranges
}

export async function sha256BytesHex(bytes: Uint8Array): Promise<string> {
  if (bytes.byteLength === 0) return EMPTY_BYTES_SHA256
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function sliceUtf8LineRange(
  bytes: Uint8Array,
  ranges: ReadonlyArray<{ start: number; contentEnd: number; end: number }>,
  startLine: number,
  lineCount: number,
): Uint8Array {
  if (lineCount <= 0) return new Uint8Array(0)
  const lineTotal = ranges.length
  const endLine = startLine + lineCount - 1
  if (startLine < 1 || endLine > lineTotal) return new Uint8Array(0)
  if (endLine < lineTotal) {
    return bytes.subarray(ranges[startLine - 1]!.start, ranges[endLine - 1]!.end)
  }
  if (startLine === 1) {
    return bytes
  }
  return bytes.subarray(ranges[startLine - 2]!.contentEnd, bytes.length)
}

/**
 * Converts Monaco's `0`-sentinel `ILineChange` representation into canonical 1-based
 * `(origStartLine, origLineCount, modStartLine, modLineCount)` coordinates and computes
 * occurrence-disambiguated hunk keys + raw-byte SHA-256 digests.
 */
export async function normalizeMonacoLineChanges(
  lineChanges: readonly monaco.editor.ILineChange[],
  beforeText: string,
  afterText: string,
  isCancelled?: () => boolean,
): Promise<NormalizedDiffHunk[]> {
  const beforeBytes = utf8Encoder.encode(beforeText)
  const afterBytes = utf8Encoder.encode(afterText)
  const beforeRanges = computeUtf8LineByteRanges(beforeBytes)
  const afterRanges = computeUtf8LineByteRanges(afterBytes)

  const parsedCoords = lineChanges.map((change, index) => {
    const origLineCount =
      change.originalEndLineNumber === 0
        ? 0
        : Math.max(0, change.originalEndLineNumber - change.originalStartLineNumber + 1)
    const origStartLine =
      change.originalEndLineNumber === 0
        ? change.originalStartLineNumber + 1
        : Math.max(1, change.originalStartLineNumber)

    const modLineCount =
      change.modifiedEndLineNumber === 0
        ? 0
        : Math.max(0, change.modifiedEndLineNumber - change.modifiedStartLineNumber + 1)
    const modStartLine =
      change.modifiedEndLineNumber === 0
        ? change.modifiedStartLineNumber + 1
        : Math.max(1, change.modifiedStartLineNumber)

    const anchorLine =
      modLineCount > 0
        ? modStartLine
        : Math.max(
            1,
            Math.min(change.modifiedStartLineNumber || 1, Math.max(1, afterRanges.length)),
          )

    return {
      index,
      origStartLine,
      origLineCount,
      modStartLine,
      modLineCount,
      anchorLine,
      beforeSlice: sliceUtf8LineRange(beforeBytes, beforeRanges, origStartLine, origLineCount),
      afterSlice: sliceUtf8LineRange(afterBytes, afterRanges, modStartLine, modLineCount),
    }
  })

  const hashes: Array<{ before: string; after: string }> = Array.from({
    length: parsedCoords.length,
  })
  for (let offset = 0; offset < parsedCoords.length; offset += HUNK_HASH_BATCH_SIZE) {
    if (isCancelled?.()) return []
    const batch = parsedCoords.slice(offset, offset + HUNK_HASH_BATCH_SIZE)
    // oxlint-disable-next-line no-await-in-loop -- Bounded 16-hunk batches keep WebCrypto work responsive and cancellable.
    const batchHashes = await Promise.all(
      batch.map(async (item) => ({
        before: await sha256BytesHex(item.beforeSlice),
        after: await sha256BytesHex(item.afterSlice),
      })),
    )
    for (let j = 0; j < batchHashes.length; j += 1) {
      hashes[offset + j] = batchHashes[j]!
    }
  }
  if (isCancelled?.()) return []

  const seenFingerprints = new Map<string, number>()
  const normalized: NormalizedDiffHunk[] = []
  for (let index = 0; index < parsedCoords.length; index += 1) {
    const coord = parsedCoords[index]!
    const digest = hashes[index]!
    const fingerprint = `${digest.before.slice(0, 16)}:${digest.after.slice(0, 16)}`
    const occurrenceOrdinal = seenFingerprints.get(fingerprint) ?? 0
    seenFingerprints.set(fingerprint, occurrenceOrdinal + 1)
    normalized.push({
      index: coord.index,
      hunkKey: `${fingerprint}#${occurrenceOrdinal}`,
      occurrenceOrdinal,
      origStartLine: coord.origStartLine,
      origLineCount: coord.origLineCount,
      modStartLine: coord.modStartLine,
      modLineCount: coord.modLineCount,
      anchorLine: coord.anchorLine,
      hunkBeforeSha256: digest.before,
      hunkAfterSha256: digest.after,
    })
  }
  return normalized
}

const SYMBOL_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]{1,127}$/u
const NON_SYMBOL_KEYWORDS = new Set([
  'as',
  'async',
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'from',
  'function',
  'if',
  'implements',
  'import',
  'in',
  'instanceof',
  'interface',
  'let',
  'new',
  'null',
  'of',
  'private',
  'protected',
  'public',
  'readonly',
  'return',
  'static',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'type',
  'typeof',
  'undefined',
  'var',
  'void',
  'while',
  'yield',
])

const LOCAL_CALL_KEYWORD_RE =
  /^(?:if|for|while|switch|catch|return|await|throw|new|delete|typeof|sizeof|yield|super|this|import|require|assert|else|case)\b/u
const LOCAL_METHOD_MODIFIERS = new Set([
  'abstract',
  'async',
  'final',
  'get',
  'override',
  'private',
  'protected',
  'public',
  'readonly',
  'set',
  'static',
  'virtual',
])

export interface ExtractedModuleSpecifier {
  readonly specifier: string
  readonly startColumn: number
  readonly endColumn: number
}

export function normalizePythonImportPath(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('.')) return trimmed.replaceAll('.', '/')
  const leadingDots = /^(\.+)/u.exec(trimmed)?.[1]?.length ?? 1
  const rest = trimmed.slice(leadingDots).replaceAll('.', '/')
  const prefix = leadingDots <= 1 ? './' : '../'.repeat(leadingDots - 1)
  return `${prefix}${rest}`
}

/**
 * Extracts a relative module / include path when 1-based `column` rests inside it on `lineContent`.
 * Supports JS/TS `import`/`export`/`require`, CSS `@import`, C/C++ `#include "..."`, and Python `from .mod import`.
 */
export function extractModuleSpecifierAtPosition(
  lineContent: string,
  column: number,
): ExtractedModuleSpecifier | undefined {
  if (!lineContent || lineContent.length > 1024 || column < 1) return undefined

  const quotedPatterns = [
    /\b(?:from|import|export)\s+(?:type\s+)?['"]([^'"]+)['"]/gu,
    /\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/gu,
    /@import\s+(?:url\(\s*)?['"]([^'"]+)['"]/gu,
  ]
  for (const regex of quotedPatterns) {
    for (const match of lineContent.matchAll(regex)) {
      const raw = match[1]?.trim()
      if (!raw || (!raw.startsWith('./') && !raw.startsWith('../'))) continue
      const innerStart = match.index + match[0].indexOf(match[1]!)
      const startColumn = innerStart + 1
      const endColumn = innerStart + match[1]!.length + 1
      if (column >= startColumn && column <= endColumn) {
        return { specifier: raw, startColumn, endColumn }
      }
    }
  }

  const includeMatch = /^\s*#\s*include\s*"([^"]+)"/u.exec(lineContent)
  if (includeMatch?.[1]) {
    const raw = includeMatch[1].trim()
    if (raw && !raw.startsWith('/')) {
      const innerStart = includeMatch[0].indexOf(includeMatch[1])
      const startColumn = innerStart + 1
      const endColumn = innerStart + includeMatch[1].length + 1
      if (column >= startColumn && column <= endColumn) {
        const specifier = raw.startsWith('./') || raw.startsWith('../') ? raw : `./${raw}`
        return { specifier, startColumn, endColumn }
      }
    }
  }

  const pyMatch = /^\s*from\s+(\.+[A-Za-z0-9_.]*)\s+import\b/u.exec(lineContent)
  if (pyMatch?.[1]) {
    const raw = pyMatch[1]
    const innerStart = pyMatch[0].indexOf(raw)
    const startColumn = innerStart + 1
    const endColumn = innerStart + raw.length + 1
    if (column >= startColumn && column <= endColumn) {
      const specifier = normalizePythonImportPath(raw)
      if (specifier.length > 2) {
        return { specifier, startColumn, endColumn }
      }
    }
  }

  return undefined
}

function classifyLocalDeclaration(
  lineText: string,
  symbol: string,
  hasFollowingMethodSignature?: () => boolean,
): { kind: WorkspaceSymbolDefinitionCandidate['kind']; column: number } | null {
  if (!symbol || LOCAL_CALL_KEYWORD_RE.test(symbol) || !lineText.includes(symbol)) return null
  const code = lineText
    .slice(0, 4096)
    .replace(
      /(?:\/\/|#|--).*|\/\*.*?(?:\*\/|$)|"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|`(?:\\.|[^`\\])*`?/gu,
      (text) => ' '.repeat(text.length),
    )
  if (/^\s*\*\s/u.test(code)) return null
  const memberIndent = /^(?:\t| {2}| {4})\S/u.test(code)
  for (const match of code.matchAll(/[A-Za-z_$][\w$]*/gu)) {
    if (match[0] !== symbol) continue
    const prefix = code.slice(0, match.index).trim()
    const tail = code.slice(match.index + symbol.length).trim()
    let kind: WorkspaceSymbolDefinitionCandidate['kind'] | null = null
    if (/^export\s+(?:type\s+)?\{[^}]*$/u.test(prefix)) {
      kind = 'export'
    } else if (/^case\s+object$/u.test(prefix)) {
      kind = 'class'
    } else if ((!prefix || /[{,]$/u.test(prefix)) && /^\??\s*:\s*(?:async\s*)?\(/u.test(tail)) {
      kind = 'method'
    } else if (!/[=;{}]/u.test(prefix) && !LOCAL_CALL_KEYWORD_RE.test(prefix)) {
      if (
        /(?:^|\s)(?:defp?|def\s+self\.|fn|macro_rules!|function(?:\s*[*&])?|function\s+[\w$]+[.:])$/u.test(
          prefix,
        ) ||
        /(?:^|\s)func(?:\s*\([^)]*\))?$/u.test(prefix) ||
        /(?:^|\s)fun(?:\s*<[^>]*>)?(?:\s+[\w$.<>?]+\.)?$/u.test(prefix)
      ) {
        kind = 'function'
      } else if (/(?:^|\s)(?:class|struct|actor|object|defmodule|message)$/u.test(prefix)) {
        kind = 'class'
      } else if (/(?:^|\s)(?:interface|trait|protocol|service)$/u.test(prefix)) {
        kind = 'interface'
      } else if (/(?:^|\s)(?:type|enum|mod)$/u.test(prefix)) {
        kind = 'type'
      } else if (/(?:^|\s)rpc$/u.test(prefix)) {
        kind = 'method'
      } else if (
        /(?:^|\s)(?:const|let|var|val|static(?:\s+mut)?)$/u.test(prefix) &&
        /^(?:$|[=:;,])/u.test(tail)
      ) {
        const rhs = /^(?::[^=]*)?=\s*(.*)$/u.exec(tail)?.[1] ?? ''
        kind =
          /^(?:async\s+)?function\b/u.test(rhs) ||
          /^(?:async\s*)?(?:<[^>]*>\s*)?(?:[\w$]+|\([^)]*\)(?:\s*:[^=]*)?)\s*=>/u.test(rhs)
            ? 'function'
            : 'const'
      } else if (!prefix && /^\?\s*\(/u.test(tail)) {
        kind = 'interface'
      } else if (/^(?:<[^>]*>\s*)?\(/u.test(tail)) {
        if (!prefix) {
          if (
            /^(?:<[^>]*>\s*)?\([^()]*\)\s*(?:\{|:)/u.test(tail) ||
            (memberIndent && /^(?:<[^>]*>\s*)?\($/u.test(tail) && hasFollowingMethodSignature?.())
          ) {
            kind = 'method'
          }
        } else if (
          !prefix.endsWith('.') &&
          !/(?:->|&&|\s\?)$/u.test(prefix) &&
          /^[\w$][\w$.\s<>,?[\]*&:]*$/u.test(prefix)
        ) {
          const words = prefix.split(/\s+/u)
          if (!words.some((w) => LOCAL_CALL_KEYWORD_RE.test(w))) {
            if (words.every((w) => LOCAL_METHOD_MODIFIERS.has(w))) {
              kind = 'method'
            } else if (prefix.endsWith('::')) {
              if (words.length > 1) kind = 'method'
            } else if (
              !/[:,]$/u.test(prefix) &&
              !(
                /^(?:const|let|val|var|function|class|export|type|def|fn|func|fun)\b/u.test(
                  prefix,
                ) && words.length === 1
              )
            ) {
              kind = LOCAL_METHOD_MODIFIERS.has(words[0]!) ? 'method' : 'function'
            }
          }
        }
      }
    }
    if (kind) return { kind, column: match.index + 1 }
  }
  return null
}

/**
 * Extracts static import specifiers from an open Monaco model to rank cross-file definitions.
 */
export function extractImportHintsFromText(content: string): string[] {
  const hints = new Set<string>()
  const verbatimPatterns = [
    /\b(?:import|export)[ \t]+(?:type[ \t]+)?[^\n]{0,160}?\bfrom[ \t]+['"]([^'"]+)['"]/gu,
    /\brequire\([ \t]*['"]([^'"]+)['"][ \t]*\)/gu,
    /^[ \t]*#[ \t]*include[ \t]+"([^"]+)"/gmu,
  ]
  for (const regex of verbatimPatterns) {
    for (const match of content.matchAll(regex)) {
      const spec = match[1]?.trim()
      if (!spec || spec.length > 256) continue
      hints.add(spec)
      if (hints.size >= 64) return [...hints]
    }
  }
  const pythonPattern = /^[ \t]*from[ \t]+([A-Za-z0-9_.]+)[ \t]+import\b/gmu
  for (const match of content.matchAll(pythonPattern)) {
    const spec = match[1]?.trim()
    if (!spec || spec.length > 256) continue
    hints.add(normalizePythonImportPath(spec))
    if (hints.size >= 64) return [...hints]
  }
  return [...hints]
}

/**
 * Tier 1 symbol lookup: scans the active open `ITextModel` for local declarations of `symbol`.
 */
export function scanLocalModelSymbolDefinitions(
  model: MonacoInteractionsModelLike,
  filePath: string,
  symbol: string,
): WorkspaceSymbolDefinitionCandidate[] {
  if (!SYMBOL_IDENTIFIER_RE.test(symbol) || NON_SYMBOL_KEYWORDS.has(symbol)) return []
  const lineCount = model.getLineCount()
  const results: WorkspaceSymbolDefinitionCandidate[] = []
  for (let lineNumber = 1; lineNumber <= lineCount; lineNumber += 1) {
    const lineContent = model.getLineContent(lineNumber)
    if (!lineContent.includes(symbol)) continue
    const match = classifyLocalDeclaration(lineContent, symbol, () => {
      const limit = Math.min(lineCount, lineNumber + 6)
      for (let look = lineNumber + 1; look <= limit; look += 1) {
        const nextLine = model.getLineContent(look).trim()
        if (/\)\s*(?:\{|:)/u.test(nextLine)) return true
        if (/\)\s*[;.,]/u.test(nextLine)) return false
      }
      return false
    })
    if (!match) continue
    results.push({
      path: filePath,
      line: lineNumber,
      column: match.column,
      kind: match.kind,
      preview: lineContent.trim().slice(0, 240),
      sameFile: true,
      importMatch: false,
    })
    if (results.length >= 12) break
  }
  return results
}

export interface PlaceholderZoneSpec {
  readonly id: string
  readonly afterLineNumber: number
  readonly heightInPx: number
}

/**
 * Manages Monaco `IViewZone` placeholder slots with `onDomNodeTop` / `onComputedHeight` layout
 * tracking (hiding portals when `computedHeight === 0` and never calling `layoutZone` inside
 * `onDidChangeViewZones`).
 */
const EMPTY_OVERLAY_LAYOUTS: Readonly<Record<string, OverlayZoneLayout>> = {}

function overlayLayoutsEqual(
  left: Readonly<Record<string, OverlayZoneLayout>>,
  right: Readonly<Record<string, OverlayZoneLayout>>,
): boolean {
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys) {
    const a = left[key]
    const b = right[key]
    if (!a || !b) return false
    if (a.visible !== b.visible || a.height !== b.height) return false
    if (a.visible && Math.abs(a.top - b.top) >= 0.5) return false
  }
  return true
}

export interface MonacoPlaceholderZonesEditorLike {
  getLayoutInfo(): { height: number }
  getModel?: (() => unknown) | undefined
  revealLineInCenterIfOutsideViewport?: ((lineNumber: number) => void) | undefined
  onDidChangeModel(listener: () => void): { dispose(): void }
  onDidLayoutChange(listener: () => void): { dispose(): void }
  changeViewZones(
    callback: (accessor: {
      addZone(zone: {
        afterLineNumber: number
        heightInPx: number
        domNode: HTMLElement
        suppressMouseDown?: boolean
        onDomNodeTop?: (top: number) => void
        onComputedHeight?: (height: number) => void
      }): string
      removeZone(id: string): void
    }) => void,
  ): void
}

export function isMonacoModelAlignedWithPath(
  model: unknown,
  expectedPath: string | undefined,
  options?: { readonly requireModel?: boolean },
): boolean {
  if (!expectedPath) return true
  if (!model || typeof model !== 'object') return !options?.requireModel
  const uri = Reflect.get(model, 'uri')
  if (!uri || typeof uri !== 'object') return true
  const rawUriPath = Reflect.get(uri, 'path')
  if (typeof rawUriPath !== 'string') return true
  const normalizedExpected = `/${expectedPath.replaceAll('\\', '/').replace(/^\/+/u, '')}`
  return rawUriPath === normalizedExpected
}

export function useMonacoPlaceholderZones(
  editor: MonacoPlaceholderZonesEditorLike | undefined,
  specs: readonly PlaceholderZoneSpec[],
  expectedModelPath?: string,
): Readonly<Record<string, OverlayZoneLayout>> {
  const [layoutsState, setLayoutsState] = useState<{
    readonly editor: MonacoPlaceholderZonesEditorLike | undefined
    readonly layouts: Record<string, OverlayZoneLayout>
  }>({ editor: undefined, layouts: {} })
  const [modelGeneration, setModelGeneration] = useState(0)
  const rafRef = useRef<number | undefined>(undefined)
  const pendingRef = useRef<Record<string, OverlayZoneLayout>>({})
  const rawMetricsRef = useRef<Record<string, { top: number | undefined; height: number }>>({})
  const lastFlushedRef = useRef<{
    readonly editor: MonacoPlaceholderZonesEditorLike | undefined
    readonly layouts: Record<string, OverlayZoneLayout>
  }>({ editor: undefined, layouts: {} })
  const prevEditorRef = useRef<MonacoPlaceholderZonesEditorLike | undefined>(undefined)
  const prevModelGenRef = useRef<number>(-1)

  useEffect(() => {
    if (!editor) return undefined
    const disposable = editor.onDidChangeModel(() => {
      setModelGeneration((gen) => gen + 1)
    })
    return () => disposable.dispose()
  }, [editor])

  const specsKey = specs.map((s) => `${s.id}:${s.afterLineNumber}:${s.heightInPx}`).join('|')

  useEffect(() => {
    if (!editor) {
      prevEditorRef.current = undefined
      prevModelGenRef.current = -1
      pendingRef.current = {}
      rawMetricsRef.current = {}
      return undefined
    }
    if (
      expectedModelPath &&
      !isMonacoModelAlignedWithPath(editor.getModel?.(), expectedModelPath)
    ) {
      return undefined
    }
    const sameModel =
      prevEditorRef.current === editor && prevModelGenRef.current === modelGeneration
    prevEditorRef.current = editor
    prevModelGenRef.current = modelGeneration
    const zoneIds: string[] = []
    const prevFlushed =
      lastFlushedRef.current.editor === editor ? lastFlushedRef.current.layouts : {}
    pendingRef.current = {}
    rawMetricsRef.current = {}
    const computeLayout = (
      id: string,
      top: number | undefined,
      height: number,
    ): OverlayZoneLayout => {
      const viewportHeight = editor.getLayoutInfo().height || 800
      const visible =
        top !== undefined &&
        height > 0 &&
        top > -10_000 &&
        top + height >= -OVERLAY_VIEWPORT_OVERSCAN_PX &&
        top <= viewportHeight + OVERLAY_VIEWPORT_OVERSCAN_PX
      return {
        id,
        top: visible ? top : OFFSCREEN_ZONE_TOP,
        height,
        visible,
      }
    }
    // Preserve last known positions for existing zone IDs on the same model while height refines
    // (e.g. ResizeObserver measuring a CodeTrailCalloutCard) so portals never unmount for 1 frame.
    if (sameModel) {
      for (const spec of specs) {
        const existing = prevFlushed[spec.id]
        if (existing?.visible) {
          rawMetricsRef.current[spec.id] = { top: existing.top, height: spec.heightInPx }
          pendingRef.current[spec.id] = computeLayout(spec.id, existing.top, spec.heightInPx)
        }
      }
    }
    const scheduleFlush = (): void => {
      if (rafRef.current !== undefined) return
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = undefined
        const next = { ...pendingRef.current }
        if (
          lastFlushedRef.current.editor === editor &&
          overlayLayoutsEqual(lastFlushedRef.current.layouts, next)
        ) {
          return
        }
        lastFlushedRef.current = { editor, layouts: next }
        setLayoutsState({ editor, layouts: next })
      })
    }

    editor.changeViewZones((accessor) => {
      for (const spec of specs) {
        const domNode = document.createElement('div')
        domNode.style.pointerEvents = 'none'
        const zoneId = accessor.addZone({
          afterLineNumber: Math.max(0, spec.afterLineNumber),
          heightInPx: Math.max(24, spec.heightInPx),
          domNode,
          suppressMouseDown: true,
          onDomNodeTop: (top) => {
            const metric = rawMetricsRef.current[spec.id] ?? {
              top: undefined,
              height: spec.heightInPx,
            }
            metric.top = top
            rawMetricsRef.current[spec.id] = metric
            pendingRef.current[spec.id] = computeLayout(spec.id, metric.top, metric.height)
            scheduleFlush()
          },
          onComputedHeight: (height) => {
            const metric = rawMetricsRef.current[spec.id] ?? {
              top: undefined,
              height,
            }
            metric.height = height
            rawMetricsRef.current[spec.id] = metric
            pendingRef.current[spec.id] = computeLayout(spec.id, metric.top, metric.height)
            scheduleFlush()
          },
        })
        zoneIds.push(zoneId)
      }
    })
    scheduleFlush()

    const layoutDisposable = editor.onDidLayoutChange(() => {
      for (const [id, metric] of Object.entries(rawMetricsRef.current)) {
        pendingRef.current[id] = computeLayout(id, metric.top, metric.height)
      }
      scheduleFlush()
    })

    return () => {
      layoutDisposable.dispose()
      if (rafRef.current !== undefined) {
        window.cancelAnimationFrame(rafRef.current)
        rafRef.current = undefined
      }
      if (zoneIds.length > 0) {
        try {
          editor.changeViewZones((accessor) => {
            for (const id of zoneIds) accessor.removeZone(id)
          })
        } catch {
          // Editor already disposed.
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `specsKey` & `modelGeneration` capture full spec/model identity without churn.
  }, [editor, expectedModelPath, modelGeneration, specsKey])

  return editor && layoutsState.editor === editor ? layoutsState.layouts : EMPTY_OVERLAY_LAYOUTS
}

/**
 * Attaches gutter `+` line-comment hover/click (strictly ignoring `CONTENT_VIEW_ZONE` targets)
 * and 2-tier `Ctrl/Cmd + Click` (including macOS `Ctrl+Click` `contextmenu` interception)
 * symbol-jump listeners onto a live Monaco `ICodeEditor`.
 */
export interface MonacoInteractionsModelLike {
  getLineContent(lineNumber: number): string
  getLineCount(): number
  getValue(): string
  getWordAtPosition(
    position: monaco.IPosition,
  ): { readonly word: string; readonly startColumn: number; readonly endColumn: number } | null
}

export interface MonacoDecorationsCollectionLike {
  set(newDecorations: monaco.editor.IModelDeltaDecoration[]): void
  clear(): void
}

export interface MonacoMouseEventLike {
  readonly target: {
    readonly type: monaco.editor.MouseTargetType
    readonly position: monaco.IPosition | null
  }
  readonly event: {
    readonly browserEvent: {
      readonly metaKey: boolean
      readonly ctrlKey: boolean
      readonly button: number
      readonly clientX: number
      readonly clientY: number
    }
    preventDefault(): void
    stopPropagation(): void
  }
}

export interface MonacoInteractionsEditorLike {
  getDomNode(): HTMLElement | null
  getModel(): MonacoInteractionsModelLike | null
  getPosition?: (() => monaco.Position | null) | undefined
  getScrolledVisiblePosition?:
    | ((position: monaco.IPosition) => { top: number; left: number; height: number } | null)
    | undefined
  createDecorationsCollection?:
    | ((decorations?: monaco.editor.IModelDeltaDecoration[]) => MonacoDecorationsCollectionLike)
    | undefined
  getTopForLineNumber(lineNumber: number): number
  getScrollTop(): number
  getTargetAtClientPoint(clientX: number, clientY: number): monaco.editor.IMouseTarget | null
  onMouseMove(listener: (e: MonacoMouseEventLike) => void): { dispose(): void }
  onMouseLeave(listener: () => void): { dispose(): void }
  onMouseDown(listener: (e: MonacoMouseEventLike) => void): { dispose(): void }
  onDidScrollChange(listener: () => void): { dispose(): void }
}

function resolveHoverLinkRange(
  model: MonacoInteractionsModelLike,
  position: monaco.IPosition,
): monaco.IRange | undefined {
  const lineContent = model.getLineContent(position.lineNumber)
  const modSpec = extractModuleSpecifierAtPosition(lineContent, position.column)
  if (modSpec) {
    return {
      startLineNumber: position.lineNumber,
      startColumn: modSpec.startColumn,
      endLineNumber: position.lineNumber,
      endColumn: modSpec.endColumn,
    }
  }
  const word = model.getWordAtPosition(position)
  if (!word || !SYMBOL_IDENTIFIER_RE.test(word.word) || NON_SYMBOL_KEYWORDS.has(word.word)) {
    return undefined
  }
  return {
    startLineNumber: position.lineNumber,
    startColumn: word.startColumn,
    endLineNumber: position.lineNumber,
    endColumn: word.endColumn,
  }
}

export function useMonacoCodeReviewInteractions(input: {
  editor: MonacoInteractionsEditorLike | undefined
  secondaryEditor?: MonacoInteractionsEditorLike | undefined
  filePath: string | undefined
  secondaryFilePath?: string | undefined
  canComment: boolean
  onGutterCommentLine?: ((lineNumber: number) => void) | undefined
  onSymbolJump?: ((trigger: CodeReviewSymbolJumpTrigger) => void) | undefined
}): { hoveredGutterLine: { lineNumber: number; top: number } | undefined } {
  const {
    editor,
    secondaryEditor,
    filePath,
    secondaryFilePath,
    canComment,
    onGutterCommentLine,
    onSymbolJump,
  } = input
  const [hoveredState, setHoveredState] = useState<
    { filePath: string; lineNumber: number; top: number } | undefined
  >(undefined)
  const onGutterRef = useRef(onGutterCommentLine)
  const onSymbolRef = useRef(onSymbolJump)

  useEffect(() => {
    onGutterRef.current = onGutterCommentLine
    onSymbolRef.current = onSymbolJump
  }, [onGutterCommentLine, onSymbolJump])

  useEffect(() => {
    if (!editor || !filePath) {
      return undefined
    }

    const attachEditor = (
      targetEditor: MonacoInteractionsEditorLike,
      allowGutterComment: boolean,
      targetFilePath: string,
    ): (() => void) => {
      let linkDecorations: MonacoDecorationsCollectionLike | undefined
      let linkRangeKey = ''
      let lastContentHoverPos: monaco.IPosition | undefined

      const clearHoverLink = (): void => {
        if (linkRangeKey === '') return
        linkRangeKey = ''
        linkDecorations?.clear()
        linkDecorations = undefined
      }

      const syncHoverLink = (
        position: monaco.IPosition | undefined,
        modifierActive: boolean,
      ): void => {
        if (!modifierActive || !position || !targetEditor.createDecorationsCollection) {
          clearHoverLink()
          return
        }
        const model = targetEditor.getModel()
        if (!model) {
          clearHoverLink()
          return
        }
        const range = resolveHoverLinkRange(model, position)
        if (!range) {
          clearHoverLink()
          return
        }
        const nextKey = `${range.startLineNumber}:${range.startColumn}:${range.endColumn}`
        if (nextKey === linkRangeKey) return
        linkRangeKey = nextKey
        const decoration: monaco.editor.IModelDeltaDecoration = {
          range,
          options: { inlineClassName: 'pact-cr-symbol-link' },
        }
        if (linkDecorations) {
          linkDecorations.set([decoration])
        } else {
          linkDecorations = targetEditor.createDecorationsCollection([decoration])
        }
      }

      const triggerSymbolAtPosition = (
        position: monaco.IPosition | null | undefined,
        clientX: number,
        clientY: number,
      ): boolean => {
        const model = targetEditor.getModel()
        if (!model || !position || !onSymbolRef.current) return false
        const sourceSide: 'primary' | 'secondary' = allowGutterComment ? 'primary' : 'secondary'
        const lineContent = model.getLineContent(position.lineNumber)
        const modSpec = extractModuleSpecifierAtPosition(lineContent, position.column)
        if (modSpec) {
          onSymbolRef.current({
            symbol: modSpec.specifier,
            moduleSpecifier: modSpec.specifier,
            sourceSide,
            sourcePath: targetFilePath,
            line: position.lineNumber,
            column: position.column,
            clientX,
            clientY,
            localCandidates: [],
            importHints: [],
          })
          return true
        }
        const word = model.getWordAtPosition(position)
        if (!word || !SYMBOL_IDENTIFIER_RE.test(word.word) || NON_SYMBOL_KEYWORDS.has(word.word)) {
          return false
        }
        // Only scan local declarations on the primary (live/modified) editor so Before-side line
        // numbers from Split Diff are never applied directly onto Modified-side models.
        const localCandidates = allowGutterComment
          ? scanLocalModelSymbolDefinitions(model, targetFilePath, word.word)
          : []
        const importHints = extractImportHintsFromText(model.getValue())
        onSymbolRef.current({
          symbol: word.word,
          sourceSide,
          sourcePath: targetFilePath,
          line: position.lineNumber,
          column: position.column,
          clientX,
          clientY,
          localCandidates,
          importHints,
        })
        return true
      }

      const mouseMove = targetEditor.onMouseMove((event) => {
        const targetType = event.target.type
        const browserEvent = event.event.browserEvent
        if (targetType === monaco.editor.MouseTargetType.CONTENT_TEXT && event.target.position) {
          lastContentHoverPos = event.target.position
          syncHoverLink(event.target.position, browserEvent.metaKey || browserEvent.ctrlKey)
        } else {
          lastContentHoverPos = undefined
          clearHoverLink()
        }

        if (!allowGutterComment) return
        if (
          !canComment ||
          targetType === monaco.editor.MouseTargetType.CONTENT_VIEW_ZONE ||
          targetType === monaco.editor.MouseTargetType.GUTTER_VIEW_ZONE
        ) {
          setHoveredState(undefined)
          return
        }
        const isGutter =
          targetType === monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS ||
          targetType === monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN ||
          targetType === monaco.editor.MouseTargetType.GUTTER_LINE_DECORATIONS
        const lineNumber = event.target.position?.lineNumber
        if (isGutter && lineNumber && lineNumber >= 1) {
          const top = targetEditor.getTopForLineNumber(lineNumber) - targetEditor.getScrollTop()
          setHoveredState((prev) =>
            prev?.filePath === filePath &&
            prev.lineNumber === lineNumber &&
            Math.abs(prev.top - top) < 1
              ? prev
              : { filePath, lineNumber, top },
          )
        } else {
          setHoveredState(undefined)
        }
      })

      const mouseLeave = targetEditor.onMouseLeave(() => {
        lastContentHoverPos = undefined
        clearHoverLink()
        if (allowGutterComment) setHoveredState(undefined)
      })

      const scrollChange = targetEditor.onDidScrollChange(() => {
        lastContentHoverPos = undefined
        clearHoverLink()
        if (allowGutterComment) setHoveredState(undefined)
      })

      const mouseDown = targetEditor.onMouseDown((event) => {
        const targetType = event.target.type
        if (
          targetType === monaco.editor.MouseTargetType.CONTENT_VIEW_ZONE ||
          targetType === monaco.editor.MouseTargetType.GUTTER_VIEW_ZONE
        ) {
          return
        }
        if (
          allowGutterComment &&
          canComment &&
          (targetType === monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS ||
            targetType === monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN) &&
          event.target.position?.lineNumber
        ) {
          onGutterRef.current?.(event.target.position.lineNumber)
          return
        }
        const browserEvent = event.event.browserEvent
        if (
          targetType === monaco.editor.MouseTargetType.CONTENT_TEXT &&
          (browserEvent.metaKey || browserEvent.ctrlKey) &&
          browserEvent.button === 0
        ) {
          if (
            triggerSymbolAtPosition(
              event.target.position,
              browserEvent.clientX,
              browserEvent.clientY,
            )
          ) {
            clearHoverLink()
            event.event.preventDefault()
            event.event.stopPropagation()
          }
        }
      })

      // macOS Ctrl+Click fires `contextmenu` instead of left-click; intercept on code text.
      const domNode = targetEditor.getDomNode()
      const onContextMenu = (browserEvent: MouseEvent): void => {
        if (!browserEvent.ctrlKey) return
        const target = targetEditor.getTargetAtClientPoint(
          browserEvent.clientX,
          browserEvent.clientY,
        )
        if (target?.type !== monaco.editor.MouseTargetType.CONTENT_TEXT) return
        if (triggerSymbolAtPosition(target.position, browserEvent.clientX, browserEvent.clientY)) {
          clearHoverLink()
          browserEvent.preventDefault()
          browserEvent.stopPropagation()
        }
      }
      domNode?.addEventListener('contextmenu', onContextMenu, true)

      // Keyboard equivalent (F12) for symbol jump from the active caret position.
      const onEditorKeyDown = (browserEvent: KeyboardEvent): void => {
        if (browserEvent.key !== 'F12' || browserEvent.metaKey || browserEvent.ctrlKey) return
        const pos = targetEditor.getPosition?.()
        if (!pos) return
        const rect = domNode?.getBoundingClientRect()
        const visible = targetEditor.getScrolledVisiblePosition?.(pos)
        const clientX = (rect?.left ?? 160) + (visible?.left ?? 80)
        const clientY = (rect?.top ?? 120) + (visible?.top ?? 40) + (visible?.height ?? 20)
        if (triggerSymbolAtPosition(pos, clientX, clientY)) {
          browserEvent.preventDefault()
          browserEvent.stopPropagation()
        }
      }
      domNode?.addEventListener('keydown', onEditorKeyDown, true)

      const onWindowKeyDown = (browserEvent: KeyboardEvent): void => {
        if (
          (browserEvent.key === 'Meta' || browserEvent.key === 'Control') &&
          lastContentHoverPos
        ) {
          syncHoverLink(lastContentHoverPos, true)
        }
      }
      const onWindowKeyUp = (browserEvent: KeyboardEvent): void => {
        if (browserEvent.key === 'Meta' || browserEvent.key === 'Control') {
          clearHoverLink()
        }
      }
      window.addEventListener('keydown', onWindowKeyDown)
      window.addEventListener('keyup', onWindowKeyUp)
      window.addEventListener('blur', clearHoverLink)

      return () => {
        clearHoverLink()
        mouseMove.dispose()
        mouseLeave.dispose()
        scrollChange.dispose()
        mouseDown.dispose()
        domNode?.removeEventListener('contextmenu', onContextMenu, true)
        domNode?.removeEventListener('keydown', onEditorKeyDown, true)
        window.removeEventListener('keydown', onWindowKeyDown)
        window.removeEventListener('keyup', onWindowKeyUp)
        window.removeEventListener('blur', clearHoverLink)
      }
    }

    const cleanups: Array<() => void> = [attachEditor(editor, true, filePath)]
    if (secondaryEditor && secondaryEditor !== editor) {
      cleanups.push(attachEditor(secondaryEditor, false, secondaryFilePath ?? filePath))
    }
    return () => {
      for (const cleanup of cleanups) cleanup()
    }
  }, [canComment, editor, filePath, secondaryEditor, secondaryFilePath])

  const hoveredGutterLine =
    editor && filePath && canComment && hoveredState?.filePath === filePath
      ? { lineNumber: hoveredState.lineNumber, top: hoveredState.top }
      : undefined

  return { hoveredGutterLine }
}

export interface MonacoEditorPaneBounds {
  readonly left: number
  readonly width: number
  readonly contentLeft: number
  readonly rightInset: number
  readonly isSideBySide: boolean
}

/**
 * Estimates the Monaco view-zone height (px) for an inline comment card given the effective
 * text column width, weighting wide non-ASCII / CJK glyphs as 2 Latin columns and capping at
 * 8 visible lines (matching the card body's `max-h-[176px] overflow-y-auto` scroll ceiling).
 */
export function estimateInlineCommentZoneHeight(
  body: string,
  availableTextWidthPx: number,
): number {
  const columnsPerLine = Math.max(18, Math.floor(Math.max(160, availableTextWidthPx) / 7.6))
  let wrappedLines = 0
  for (const rawLine of body.split('\n')) {
    if (rawLine.length === 0) {
      wrappedLines += 1
      continue
    }
    let visualCols = 0
    for (let i = 0; i < rawLine.length; i += 1) {
      visualCols += rawLine.charCodeAt(i) > 0x7f ? 2 : 1
    }
    wrappedLines += Math.max(1, Math.ceil(visualCols / columnsPerLine))
  }
  const visibleLines = Math.max(1, Math.min(8, wrappedLines))
  return 58 + visibleLines * 22
}

export interface MonacoBoundsEditorLike {
  getDomNode(): HTMLElement | null
  getLayoutInfo(): {
    readonly contentLeft: number
    readonly verticalScrollbarWidth: number
    readonly minimap: { readonly minimapWidth: number }
  }
  onDidLayoutChange(listener: () => void): { dispose(): void }
}

/**
 * Tracks the horizontal offset, width, code-column start (`contentLeft`), and right scrollbar
 * clearance of `editor`'s DOM box relative to the overlay container so both inline and split
 * diff modes anchor gutter `+`, hunk bars, and inline comment cards inside the code column
 * without colliding with line numbers or Monaco's right overview ruler / scrollbar.
 */
export function useMonacoEditorPaneBounds(
  editor: MonacoBoundsEditorLike | undefined,
  overlayRef: React.RefObject<HTMLDivElement | null>,
): MonacoEditorPaneBounds | undefined {
  const [boundsState, setBoundsState] = useState<
    { readonly editor: MonacoBoundsEditorLike; readonly bounds: MonacoEditorPaneBounds } | undefined
  >(undefined)

  useEffect(() => {
    if (!editor) return undefined
    const measure = (): void => {
      const editorDom = editor.getDomNode()
      const overlayHost = overlayRef.current?.parentElement
      if (!editorDom || !overlayHost) return
      const hostRect = overlayHost.getBoundingClientRect()
      const editorRect = editorDom.getBoundingClientRect()
      if (editorRect.width <= 0) return
      const layoutInfo = editor.getLayoutInfo()
      const nextLeft = Math.max(0, Math.round(editorRect.left - hostRect.left))
      const nextWidth = Math.round(editorRect.width)
      // Always honor Monaco's true `contentLeft` so overlays never bleed into the line-number gutter.
      const nextContentLeft = layoutInfo.contentLeft > 0 ? Math.round(layoutInfo.contentLeft) : 68
      const scrollbarWidth = Math.max(12, Math.round(layoutInfo.verticalScrollbarWidth))
      const minimapWidth = Math.max(0, Math.round(layoutInfo.minimap.minimapWidth))
      // `.diffOverview` sits outside `editorRect`, so `scrollbar + minimap + 8px` keeps a clean gap
      // from the vertical scrollbar without starving narrow Split Diff panes.
      const nextRightInset = Math.max(20, scrollbarWidth + minimapWidth + 8)
      const nextIsSideBySide = Boolean(editorDom.closest('.monaco-diff-editor.side-by-side'))
      setBoundsState((prev) =>
        prev &&
        prev.editor === editor &&
        prev.bounds.left === nextLeft &&
        prev.bounds.width === nextWidth &&
        prev.bounds.contentLeft === nextContentLeft &&
        prev.bounds.rightInset === nextRightInset &&
        prev.bounds.isSideBySide === nextIsSideBySide
          ? prev
          : {
              editor,
              bounds: {
                left: nextLeft,
                width: nextWidth,
                contentLeft: nextContentLeft,
                rightInset: nextRightInset,
                isSideBySide: nextIsSideBySide,
              },
            },
      )
    }
    const rafId = window.requestAnimationFrame(measure)
    const layoutDisp = editor.onDidLayoutChange(measure)
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : undefined
    const host = overlayRef.current?.parentElement
    const editorDom = editor.getDomNode()
    if (host && resizeObserver) resizeObserver.observe(host)
    if (editorDom && resizeObserver) resizeObserver.observe(editorDom)
    return () => {
      window.cancelAnimationFrame(rafId)
      layoutDisp.dispose()
      resizeObserver?.disconnect()
    }
  }, [editor, overlayRef])

  return editor && boundsState?.editor === editor ? boundsState.bounds : undefined
}

export interface ActiveFileContentState {
  readonly key: string
  readonly path?: string | undefined
  readonly mode?: 'diff' | 'file' | undefined
  readonly error?: string | undefined
  readonly beforePreview?: WorkspaceChangeFilePreview | undefined
  readonly afterPreview?: WorkspaceChangeFilePreview | undefined
  readonly fullFile?: ProjectFile | undefined
}

/**
 * Owns active file/diff loading, bounded LRU preview caching, cross-mode viewer retention,
 * and idle-safe adjacent Code Trail step prefetching (`+1`, `-1`) for `CodeReviewWorkbench`.
 */
export function useCodeReviewFileContent(input: {
  readonly hostKey: string
  readonly sessionId: string
  readonly scope: CodeReviewScope
  readonly refreshNonce: number
  readonly fileRetryNonce: number
  readonly offlineBlocked: boolean
  readonly activePath: string | undefined
  readonly effectiveMode: 'diff' | 'file'
  readonly contentKey: string
  readonly activeChangedFile: WorkspaceFileChange | undefined
  readonly changedFiles: readonly WorkspaceFileChange[]
  readonly lookedUpFilesByPath: ReadonlyMap<string, WorkspaceFileChange> | undefined
  readonly activeTrail: CodeTrail | undefined
  readonly activeTrailStep: CodeTrailStep | undefined
  readonly activeTrailStepIndex: number
  readonly unavailableMessage: string
}) {
  const {
    hostKey,
    sessionId,
    scope,
    refreshNonce,
    fileRetryNonce,
    offlineBlocked,
    activePath,
    effectiveMode,
    contentKey,
    activeChangedFile,
    changedFiles,
    lookedUpFilesByPath,
    activeTrail,
    activeTrailStep,
    activeTrailStepIndex,
    unavailableMessage,
  } = input

  const [fileState, setFileState] = useState<ActiveFileContentState>({ key: '' })
  const cacheScopeKey = `${hostKey}\0${sessionId}\0${scope}\0${refreshNonce}\0${fileRetryNonce}`
  const [previewCache, setPreviewCache] = useState<BoundedPreviewCache>(EMPTY_PREVIEW_CACHE)
  if (previewCache.scopeKey && previewCache.scopeKey !== cacheScopeKey) {
    setPreviewCache(EMPTY_PREVIEW_CACHE)
  }

  const cachedPreview = useMemo(
    () =>
      fileState.key !== contentKey && activePath && !offlineBlocked
        ? lookupPreviewCache(
            previewCache,
            cacheScopeKey,
            effectiveMode,
            activePath,
            activeChangedFile?.kind ?? '',
          )
        : undefined,
    [
      activeChangedFile?.kind,
      activePath,
      cacheScopeKey,
      contentKey,
      effectiveMode,
      fileState.key,
      offlineBlocked,
      previewCache,
    ],
  )
  const resolvedFileState = useMemo<ActiveFileContentState | undefined>(
    () =>
      fileState.key === contentKey
        ? fileState
        : cachedPreview && activePath
          ? {
              key: contentKey,
              path: activePath,
              mode: cachedPreview.mode,
              beforePreview: cachedPreview.beforePreview,
              afterPreview: cachedPreview.afterPreview,
              fullFile: cachedPreview.fullFile,
            }
          : undefined,
    [activePath, cachedPreview, contentKey, fileState],
  )
  const settledFileKeyRef = useRef('')
  useLayoutEffect(() => {
    settledFileKeyRef.current =
      resolvedFileState && !resolvedFileState.error ? resolvedFileState.key : ''
  }, [resolvedFileState])
  const [retainedFileState, setRetainedFileState] = useState<
    | {
        readonly hostKey: string
        readonly sessionId: string
        readonly scope: CodeReviewScope
        readonly mode: 'diff' | 'file'
        readonly path: string
        readonly state: ActiveFileContentState
      }
    | undefined
  >(undefined)

  if (cachedPreview && resolvedFileState && fileState.key !== resolvedFileState.key) {
    setFileState(resolvedFileState)
  }

  const canRetainResolved = Boolean(
    activePath &&
    resolvedFileState &&
    resolvedFileState.key === contentKey &&
    !resolvedFileState.error &&
    !resolvedFileState.fullFile?.binaryFallback &&
    (resolvedFileState.mode !== 'diff' ||
      (resolvedFileState.beforePreview?.status === 'available' &&
        resolvedFileState.afterPreview?.status === 'available' &&
        !resolvedFileState.beforePreview.file.binaryFallback &&
        !resolvedFileState.afterPreview.file.binaryFallback)),
  )

  if (
    canRetainResolved &&
    activePath &&
    resolvedFileState &&
    (retainedFileState?.hostKey !== hostKey ||
      retainedFileState.sessionId !== sessionId ||
      retainedFileState.scope !== scope ||
      retainedFileState.mode !== effectiveMode ||
      retainedFileState.path !== activePath ||
      retainedFileState.state.key !== resolvedFileState.key)
  ) {
    setRetainedFileState({
      hostKey,
      sessionId,
      scope,
      mode: effectiveMode,
      path: activePath,
      state: resolvedFileState,
    })
  }

  const hasCacheHit = Boolean(cachedPreview)
  useEffect(() => {
    if (!activePath || offlineBlocked || settledFileKeyRef.current === contentKey || hasCacheHit) {
      return undefined
    }
    let cancelled = false
    let releaseActiveRead: (() => void) | undefined

    const loadContent = async (): Promise<void> => {
      try {
        if (effectiveMode === 'diff' && activeChangedFile) {
          const [beforeRes, afterRes] = await readDiffPreviewSides({
            hostKey,
            sessionId,
            scope,
            path: activePath,
            changeKind: activeChangedFile.kind,
            refreshNonce,
            fileRetryNonce,
          })
          if (cancelled) return
          if (!beforeRes?.ok || !afterRes?.ok) {
            const msg =
              (!beforeRes?.ok && beforeRes?.error.message) ||
              (!afterRes?.ok && afterRes?.error.message) ||
              unavailableMessage
            setRetainedFileState(undefined)
            setFileState({ key: contentKey, path: activePath, mode: 'diff', error: msg })
            return
          }
          const settled: ActiveFileContentState = {
            key: contentKey,
            path: activePath,
            mode: 'diff',
            beforePreview: beforeRes.value,
            afterPreview: afterRes.value,
          }
          setFileState(settled)
          if (beforeRes.value.status === 'available' && afterRes.value.status === 'available') {
            setPreviewCache((prev) =>
              upsertPreviewCache(prev, cacheScopeKey, {
                mode: 'diff',
                path: activePath,
                changeKind: activeChangedFile.kind,
                beforePreview: beforeRes.value,
                afterPreview: afterRes.value,
                byteLength: measurePreviewRecordBytes({
                  beforePreview: beforeRes.value,
                  afterPreview: afterRes.value,
                }),
              }),
            )
            setRetainedFileState({
              hostKey,
              sessionId,
              scope,
              mode: 'diff',
              path: activePath,
              state: settled,
            })
          } else {
            setRetainedFileState(undefined)
          }
          return
        }

        const fileRes = await readProjectFileSerialized(
          hostKey,
          sessionId,
          activePath,
          () => cancelled,
          (release) => {
            releaseActiveRead = release
          },
        )
        if (cancelled) return
        if (!fileRes) {
          setRetainedFileState(undefined)
          setFileState({
            key: contentKey,
            path: activePath,
            mode: 'file',
            error: unavailableMessage,
          })
          return
        }
        if (!fileRes.ok) {
          setRetainedFileState(undefined)
          setFileState({
            key: contentKey,
            path: activePath,
            mode: 'file',
            error: fileRes.error.message,
          })
          return
        }
        const settled: ActiveFileContentState = {
          key: contentKey,
          path: activePath,
          mode: 'file',
          fullFile: fileRes.value,
        }
        setFileState(settled)
        if (!fileRes.value.binaryFallback) {
          setPreviewCache((prev) =>
            upsertPreviewCache(prev, cacheScopeKey, {
              mode: 'file',
              path: activePath,
              changeKind: '',
              fullFile: fileRes.value,
              byteLength: measurePreviewRecordBytes({ fullFile: fileRes.value }),
            }),
          )
          setRetainedFileState({
            hostKey,
            sessionId,
            scope,
            mode: 'file',
            path: activePath,
            state: settled,
          })
        } else {
          setRetainedFileState(undefined)
        }
      } catch (error) {
        if (!cancelled) {
          setRetainedFileState(undefined)
          setFileState({
            key: contentKey,
            path: activePath,
            mode: effectiveMode,
            error: error instanceof Error ? error.message : unavailableMessage,
          })
        }
      }
    }

    void loadContent()
    return () => {
      cancelled = true
      releaseActiveRead?.()
    }
  }, [
    activeChangedFile,
    activePath,
    cacheScopeKey,
    contentKey,
    effectiveMode,
    fileRetryNonce,
    hasCacheHit,
    hostKey,
    offlineBlocked,
    refreshNonce,
    scope,
    sessionId,
    unavailableMessage,
  ])

  const fileLoading = Boolean(
    activePath && !offlineBlocked && resolvedFileState?.key !== contentKey,
  )
  const fileError = resolvedFileState?.key === contentKey ? resolvedFileState.error : undefined
  // Keep mounted viewer alive across file and diff/file transitions so Next/Prev never flashes a blank loader.
  const usableRetained =
    resolvedFileState?.key !== contentKey &&
    !fileError &&
    retainedFileState &&
    retainedFileState.hostKey === hostKey &&
    retainedFileState.sessionId === sessionId &&
    retainedFileState.scope === scope &&
    (!offlineBlocked ||
      (retainedFileState.path === activePath && retainedFileState.mode === effectiveMode)) &&
    !retainedFileState.state.fullFile?.binaryFallback
      ? retainedFileState
      : undefined
  const activeDisplayState =
    resolvedFileState?.key === contentKey ? resolvedFileState : (usableRetained?.state ?? undefined)
  const displayedPath = usableRetained ? usableRetained.path : activePath
  const displayedMode: 'diff' | 'file' = activeDisplayState?.mode ?? effectiveMode
  const isRetainedLoading = Boolean(
    usableRetained && (usableRetained.path !== activePath || usableRetained.mode !== effectiveMode),
  )
  const showInitialLoading = fileLoading && !usableRetained
  const offlineFileMissing = Boolean(
    offlineBlocked && activePath && resolvedFileState?.key !== contentKey && !usableRetained,
  )

  const previewCacheRef = useRef(previewCache)
  useLayoutEffect(() => {
    previewCacheRef.current = previewCache
  }, [previewCache])

  useEffect(() => {
    if (
      !activeTrail ||
      !activeTrailStep ||
      offlineBlocked ||
      fileLoading ||
      resolvedFileState?.key !== contentKey
    ) {
      return undefined
    }
    const candidates = [
      activeTrail.steps[activeTrailStepIndex + 1],
      activeTrail.steps[activeTrailStepIndex - 1],
    ].filter((step): step is NonNullable<typeof step> => Boolean(step))
    if (candidates.length === 0) return undefined

    let cancelled = false
    let releasePrefetch: (() => void) | undefined

    const runPrefetch = async (): Promise<void> => {
      for (const candidate of candidates) {
        if (cancelled) return
        const candidateLanguage = projectFileLanguage(candidate.filePath)
        if (
          candidateLanguage &&
          candidateLanguage !== 'json' &&
          candidateLanguage !== 'plaintext'
        ) {
          void loadProjectFileLanguage(candidateLanguage).catch(() => undefined)
        }
        const changedFile =
          changedFiles.find((f) => f.path === candidate.filePath) ??
          lookedUpFilesByPath?.get(candidate.filePath)
        try {
          // oxlint-disable-next-line no-await-in-loop -- Sequential bounded prefetch (+1 then -1).
          await prefetchCodeTrailStepPreview({
            hostKey,
            sessionId,
            scope,
            refreshNonce,
            fileRetryNonce,
            cacheScopeKey,
            stepPath: candidate.filePath,
            stepViewMode: candidate.viewMode,
            trailMode: activeTrail.mode,
            changedFile,
            getCache: () => previewCacheRef.current,
            isCancelled: () => cancelled,
            onRegisterRelease: (release) => {
              releasePrefetch = release
            },
            onResolved: (record) => {
              setPreviewCache((prev) => upsertPreviewCache(prev, cacheScopeKey, record))
            },
          })
        } catch {
          // Ignore transient speculative prefetch errors; foreground loads surface errors explicitly.
        } finally {
          releasePrefetch = undefined
        }
      }
    }

    void runPrefetch()
    return () => {
      cancelled = true
      releasePrefetch?.()
    }
  }, [
    activeTrail,
    activeTrailStep,
    activeTrailStepIndex,
    cacheScopeKey,
    changedFiles,
    contentKey,
    fileLoading,
    fileRetryNonce,
    hostKey,
    lookedUpFilesByPath,
    offlineBlocked,
    refreshNonce,
    resolvedFileState?.key,
    scope,
    sessionId,
  ])

  return {
    resolvedFileState,
    activeDisplayState,
    displayedPath,
    displayedMode,
    fileLoading,
    fileError,
    isRetainedLoading,
    showInitialLoading,
    offlineFileMissing,
  }
}
