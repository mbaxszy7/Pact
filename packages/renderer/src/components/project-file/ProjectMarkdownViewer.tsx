import { useCallback, useMemo } from 'react'

import type { ProjectFile, ProjectPreviewRootScope } from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { MessageMarkdown, type ProjectFileTarget } from '../conversation/MessageMarkdown'
import {
  RichPreviewContext,
  useRichPreviewContext,
  utf8ByteLength,
} from '../conversation/rich-media/rich-media-types'
import { ScrollArea } from '../ui/ScrollArea'

export const MARKDOWN_AUTO_PREVIEW_MAX_BYTES = 512 * 1024
export const MARKDOWN_PREVIEW_MAX_LINES = 4_000
export const MARKDOWN_PREVIEW_MAX_LINKS = 1_000
export const MARKDOWN_PREVIEW_MAX_IMAGES = 150
export const MARKDOWN_PREVIEW_MAX_CODE_FENCES = 200
export const MARKDOWN_PREVIEW_MAX_RICH_BLOCKS = 40
export const MARKDOWN_PREVIEW_MAX_BLOCK_NODES = 2_000

export interface MarkdownPreviewAdmission {
  readonly byteLength: number
  readonly withinByteBudget: boolean
  readonly withinComplexityBudget: boolean
  readonly withinRenderBudget: boolean
  readonly lineCount: number
  readonly linkCount: number
  readonly imageCount: number
  readonly codeFenceCount: number
  readonly richBlockCount: number
  readonly blockNodeEstimate: number
}

function isRichFenceLang(line: string, start: number, end: number): boolean {
  let idx = start
  while (idx < end && (line.charCodeAt(idx) === 0x20 || line.charCodeAt(idx) === 0x09)) idx += 1
  const wordStart = idx
  while (idx < end) {
    const ch = line.charCodeAt(idx)
    if (ch <= 0x20 || ch === 0x7b || ch === 0x2c) break
    idx += 1
  }
  const lang = line.slice(wordStart, idx).toLowerCase()
  return (
    lang === 'mermaid' ||
    lang === 'svg' ||
    lang === 'html' ||
    lang === 'htm' ||
    lang === 'chart' ||
    lang === 'vega' ||
    lang === 'vega-lite'
  )
}

/**
 * Single-pass O(N) admission check enforcing both UTF-8 byte size and structural DOM complexity
 * budgets so dense link/image/rich-block Markdown cannot freeze the Renderer on auto or manual preview.
 */
export function evaluateMarkdownPreviewAdmission(
  content: string,
  knownByteLength?: number,
): MarkdownPreviewAdmission {
  const byteLength =
    knownByteLength !== undefined
      ? knownByteLength
      : content.length > MARKDOWN_AUTO_PREVIEW_MAX_BYTES
        ? content.length
        : content.length * 3 <= MARKDOWN_AUTO_PREVIEW_MAX_BYTES
          ? content.length
          : utf8ByteLength(content)
  const withinByteBudget = byteLength <= MARKDOWN_AUTO_PREVIEW_MAX_BYTES
  if (!withinByteBudget) {
    return {
      byteLength,
      withinByteBudget: false,
      withinComplexityBudget: false,
      withinRenderBudget: false,
      lineCount: 0,
      linkCount: 0,
      imageCount: 0,
      codeFenceCount: 0,
      richBlockCount: 0,
      blockNodeEstimate: 0,
    }
  }

  let lineCount = 1
  let linkCount = 0
  let imageCount = 0
  let codeFenceCount = 0
  let richBlockCount = 0
  let blockNodeEstimate = 1
  let bracketCandidateCount = 0
  let hasRefDefinition = false
  let lineStartsWithBracket = false
  let openFence: { readonly char: number; readonly length: number } | undefined
  let lineStart = 0
  let prevBlank = false
  const len = content.length

  const checkLineStart = (start: number, end: number): void => {
    let effectiveEnd = end
    while (effectiveEnd > start && content.charCodeAt(effectiveEnd - 1) === 0x0d) {
      effectiveEnd -= 1
    }
    let i = start
    let indent = 0
    while (i < effectiveEnd && content.charCodeAt(i) === 0x20 && indent < 3) {
      i += 1
      indent += 1
    }
    if (i >= effectiveEnd) {
      prevBlank = true
      return
    }
    const ch = content.charCodeAt(i)
    if (
      (ch === 0x60 || ch === 0x7e) &&
      i + 2 < effectiveEnd &&
      content.charCodeAt(i + 1) === ch &&
      content.charCodeAt(i + 2) === ch
    ) {
      let runEnd = i + 3
      while (runEnd < effectiveEnd && content.charCodeAt(runEnd) === ch) runEnd += 1
      const fenceLen = runEnd - i

      if (openFence === undefined) {
        let validOpen = true
        if (ch === 0x60) {
          for (let k = runEnd; k < effectiveEnd; k += 1) {
            if (content.charCodeAt(k) === 0x60) {
              validOpen = false
              break
            }
          }
        }
        if (validOpen) {
          openFence = { char: ch, length: fenceLen }
          codeFenceCount += 1
          blockNodeEstimate += 1
          if (isRichFenceLang(content, runEnd, effectiveEnd)) {
            richBlockCount += 1
          }
          prevBlank = false
          return
        }
      } else if (openFence.char === ch && fenceLen >= openFence.length) {
        let onlyTrailingWs = true
        for (let k = runEnd; k < effectiveEnd; k += 1) {
          const tail = content.charCodeAt(k)
          if (tail !== 0x20 && tail !== 0x09) {
            onlyTrailingWs = false
            break
          }
        }
        if (onlyTrailingWs) {
          openFence = undefined
          prevBlank = false
          return
        }
      }
    }
    if (openFence === undefined) {
      if (
        prevBlank ||
        ch === 0x23 /* # */ ||
        ch === 0x3e /* > */ ||
        ch === 0x7c /* | */ ||
        ch === 0x2d /* - */ ||
        ch === 0x2a /* * */ ||
        ch === 0x2b /* + */ ||
        (ch >= 0x30 && ch <= 0x39)
      ) {
        blockNodeEstimate += 1
      }
    }
    prevBlank = false
  }

  // Track whether the current line begins (after <= 3 spaces) with `[` so `[label]:` reference
  // definitions are detected strictly in O(N) without ever calling `indexOf` across remaining text.
  const initLineBracketFlag = (start: number): boolean => {
    let i = start
    let indent = 0
    while (i < len && content.charCodeAt(i) === 0x20 && indent < 3) {
      i += 1
      indent += 1
    }
    return i < len && content.charCodeAt(i) === 0x5b /* [ */
  }
  lineStartsWithBracket = initLineBracketFlag(0)

  for (let i = 0; i < len; i += 1) {
    const ch = content.charCodeAt(i)
    if (ch === 0x0a) {
      checkLineStart(lineStart, i)
      lineCount += 1
      lineStart = i + 1
      lineStartsWithBracket = initLineBracketFlag(lineStart)
      if (
        lineCount > MARKDOWN_PREVIEW_MAX_LINES ||
        codeFenceCount > MARKDOWN_PREVIEW_MAX_CODE_FENCES ||
        richBlockCount > MARKDOWN_PREVIEW_MAX_RICH_BLOCKS ||
        blockNodeEstimate > MARKDOWN_PREVIEW_MAX_BLOCK_NODES
      ) {
        break
      }
      continue
    }

    // Count image, link, and bracket candidates conservatively across the entire document without
    // skipping on fence state, so list/blockquote-nested fences can never blind the admission gate.
    if (ch === 0x21 /* ! */ && i + 1 < len && content.charCodeAt(i + 1) === 0x5b /* [ */) {
      imageCount += 1
      if (imageCount > MARKDOWN_PREVIEW_MAX_IMAGES) break
      continue
    }
    if (ch === 0x5d /* ] */) {
      const next = i + 1 < len ? content.charCodeAt(i + 1) : 0
      if (lineStartsWithBracket && next === 0x3a /* : */) {
        hasRefDefinition = true
        lineStartsWithBracket = false
      }
      if (next === 0x28 /* ( */ || next === 0x5b /* [ */) {
        linkCount += 1
        if (linkCount > MARKDOWN_PREVIEW_MAX_LINKS) break
        continue
      }
      bracketCandidateCount += 1
      if (
        (hasRefDefinition && linkCount + bracketCandidateCount > MARKDOWN_PREVIEW_MAX_LINKS) ||
        bracketCandidateCount > MARKDOWN_PREVIEW_MAX_LINKS * 4
      ) {
        break
      }
      continue
    }
    // Count GFM autolinks (`http://` / `https://`) not already preceded by `](`
    if (
      (ch === 0x68 || ch === 0x48) &&
      i + 7 < len &&
      (content.startsWith('http://', i) ||
        content.startsWith('https://', i) ||
        content
          .slice(i, i + 8)
          .toLowerCase()
          .startsWith('http://') ||
        content
          .slice(i, i + 8)
          .toLowerCase()
          .startsWith('https://'))
    ) {
      if (!(i >= 2 && content.charCodeAt(i - 1) === 0x28 && content.charCodeAt(i - 2) === 0x5d)) {
        linkCount += 1
        if (linkCount > MARKDOWN_PREVIEW_MAX_LINKS) break
      }
      i += 6
      continue
    }
    // Count raw HTML `<img>` / `<a>` tags
    if (ch === 0x3c /* < */ && i + 3 < len) {
      const c1 = content.charCodeAt(i + 1) | 0x20
      const c2 = content.charCodeAt(i + 2) | 0x20
      if (
        c1 === 0x69 /* i */ &&
        c2 === 0x6d /* m */ &&
        (content.charCodeAt(i + 3) | 0x20) === 0x67
      ) {
        imageCount += 1
        if (imageCount > MARKDOWN_PREVIEW_MAX_IMAGES) break
      } else if (
        c1 === 0x61 /* a */ &&
        (content.charCodeAt(i + 2) === 0x20 || content.charCodeAt(i + 2) === 0x09)
      ) {
        linkCount += 1
        if (linkCount > MARKDOWN_PREVIEW_MAX_LINKS) break
      }
    }
  }
  if (lineStart < len) {
    checkLineStart(lineStart, len)
  }

  const effectiveLinkCount = hasRefDefinition ? linkCount + bracketCandidateCount : linkCount
  const withinComplexityBudget =
    lineCount <= MARKDOWN_PREVIEW_MAX_LINES &&
    effectiveLinkCount <= MARKDOWN_PREVIEW_MAX_LINKS &&
    bracketCandidateCount <= MARKDOWN_PREVIEW_MAX_LINKS * 4 &&
    imageCount <= MARKDOWN_PREVIEW_MAX_IMAGES &&
    codeFenceCount <= MARKDOWN_PREVIEW_MAX_CODE_FENCES &&
    richBlockCount <= MARKDOWN_PREVIEW_MAX_RICH_BLOCKS &&
    blockNodeEstimate <= MARKDOWN_PREVIEW_MAX_BLOCK_NODES

  return {
    byteLength,
    withinByteBudget,
    withinComplexityBudget,
    withinRenderBudget: withinByteBudget && withinComplexityBudget,
    lineCount,
    linkCount: effectiveLinkCount,
    imageCount,
    codeFenceCount,
    richBlockCount,
    blockNodeEstimate,
  }
}

export function isMarkdownPreviewAutoDefault(content: string, knownByteLength?: number): boolean {
  return evaluateMarkdownPreviewAdmission(content, knownByteLength).withinRenderBudget
}

function parentDirectoryOf(filePath: string): string {
  const normalized = filePath.replaceAll('\\', '/')
  const lastSlash = normalized.lastIndexOf('/')
  if (lastSlash < 0) return ''
  if (lastSlash === 0) return '/'
  // Preserve Windows drive root `C:/`
  if (lastSlash === 2 && /^[A-Za-z]:/u.test(normalized)) return normalized.slice(0, 3)
  return normalized.slice(0, lastSlash)
}

/**
 * Resolves a relative link or image href found inside a Markdown document against the directory
 * containing that `.md` file (preserving absolute paths, URLs, and drive prefixes unchanged).
 */
export function resolveMarkdownDocumentPath(baseFilePath: string, rawTarget: string): string {
  const trimmed = rawTarget.trim()
  if (
    !trimmed ||
    trimmed.startsWith('#') ||
    /^(?:https?:|mailto:|data:|file:|sandbox:)/iu.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[A-Za-z]:[\\/]/u.test(trimmed)
  ) {
    return trimmed
  }
  const baseDir = parentDirectoryOf(baseFilePath)
  const drivePrefixMatch = baseDir ? /^([A-Za-z]:)\//u.exec(baseDir) : null
  const drivePrefix = drivePrefixMatch?.[1]
  const isPosixAbs = !drivePrefix && baseDir.startsWith('/')
  const baseBody = drivePrefix
    ? baseDir.slice(drivePrefix.length + 1)
    : isPosixAbs
      ? baseDir.slice(1)
      : baseDir

  const baseSegments = baseBody ? baseBody.split('/').filter(Boolean) : []
  const relSegments = trimmed.replaceAll('\\', '/').split('/')
  const stack = [...baseSegments]

  for (const segment of relSegments) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (stack.length > 0) {
        stack.pop()
      } else if (!drivePrefix && !isPosixAbs) {
        return trimmed
      }
      continue
    }
    stack.push(segment)
  }

  const joined = stack.join('/')
  if (drivePrefix) return `${drivePrefix}/${joined}`
  if (isPosixAbs) return `/${joined}`
  return joined || trimmed
}

interface ProjectMarkdownViewerProps {
  file: ProjectFile
  admission?: MarkdownPreviewAdmission | undefined
  onOpenProjectFile: (target: ProjectFileTarget) => void
  onSwitchToCode?: (() => void) | undefined
}

function isAbsoluteOrSchemePath(value: string): boolean {
  const trimmed = value.trim()
  return (
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[A-Za-z]:[\\/]/u.test(trimmed) ||
    /^(?:https?:|mailto:|data:|file:|sandbox:)/iu.test(trimmed)
  )
}

export function ProjectMarkdownViewer({
  file,
  admission: suppliedAdmission,
  onOpenProjectFile,
  onSwitchToCode,
}: ProjectMarkdownViewerProps): React.JSX.Element {
  const { t } = useI18n()
  const parentRichContext = useRichPreviewContext()
  const admission = useMemo(
    () => suppliedAdmission ?? evaluateMarkdownPreviewAdmission(file.content),
    [suppliedAdmission, file.content],
  )

  const docRootScope = useMemo<ProjectPreviewRootScope | undefined>(() => {
    if (file.sourceKind === 'main') return { kind: 'main' }
    if (file.sourceKind === 'worktree' && file.sourceWorktreeId) {
      return { kind: 'worktree', worktreeId: file.sourceWorktreeId }
    }
    return undefined
  }, [file.sourceKind, file.sourceWorktreeId])

  const missingRemoteBaseScope =
    (file.sourceKind === 'worktree' && !docRootScope && !file.absolutePath) ||
    (file.sourceKind === 'external' && !file.absolutePath)

  // For same-Project roots (`current` / `main` / `worktree` with ID), resolve doc-relative links
  // against the root-relative path and propagate `docRootScope` so both Local and Remote Control
  // open targets in the exact root owning this Markdown document without needing host `absolutePath`.
  // When `sourceKind === 'worktree'` lacks a worktree ID or `sourceKind === 'external'` has no
  // local `absolutePath` (Remote Control), fail closed on relative links rather than resolving
  // against the wrong active workspace root.
  const resolutionBasePath = docRootScope
    ? (file.sourceRelativePath ?? file.relativePath.replace(/^\[[^\]]+\]\s*/u, ''))
    : file.sourceKind === 'external' || (file.sourceKind === 'worktree' && file.absolutePath)
      ? (file.absolutePath ?? file.relativePath)
      : (file.sourceRelativePath ?? file.anchorPath ?? file.relativePath)

  const resolveRelativePath = useCallback(
    (rawPath: string): string => {
      if (missingRemoteBaseScope && !isAbsoluteOrSchemePath(rawPath)) {
        return ''
      }
      return resolveMarkdownDocumentPath(resolutionBasePath, rawPath)
    },
    [missingRemoteBaseScope, resolutionBasePath],
  )

  const handleOpenTarget = useCallback(
    (target: ProjectFileTarget): void => {
      const resolvedPath = resolveRelativePath(target.path)
      if (!resolvedPath) return
      const attachRootScope = docRootScope && !isAbsoluteOrSchemePath(resolvedPath)
      onOpenProjectFile({
        ...target,
        path: resolvedPath,
        ...(attachRootScope ? { rootScope: docRootScope } : {}),
      })
    },
    [docRootScope, onOpenProjectFile, resolveRelativePath],
  )

  const scopedRichContext = useMemo(
    () => ({
      ...parentRichContext,
      sessionId: parentRichContext.sessionId ?? file.sessionId,
      rootScope: docRootScope,
      onOpenProjectFile: (alreadyResolvedPath: string) => {
        const attachRootScope = docRootScope && !isAbsoluteOrSchemePath(alreadyResolvedPath)
        onOpenProjectFile({
          path: alreadyResolvedPath,
          ...(attachRootScope ? { rootScope: docRootScope } : {}),
        })
      },
    }),
    [parentRichContext, file.sessionId, docRootScope, onOpenProjectFile],
  )

  if (!admission.withinRenderBudget) {
    return (
      <div
        className="flex min-h-0 flex-1 items-center justify-center bg-surface p-6"
        data-pact-markdown-budget-fallback
      >
        <div className="max-w-sm text-center">
          <p className="text-body font-medium text-primary">
            {t('file.preview.markdown_large_notice')}
          </p>
          {onSwitchToCode ? (
            <button
              type="button"
              data-pact-markdown-switch-code
              className="pact-pressable mt-3 inline-flex h-8 cursor-pointer items-center rounded-control border border-border bg-surface-raised px-3 text-caption font-medium text-primary hover:bg-surface-muted"
              onClick={onSwitchToCode}
            >
              {t('message.preview.tab_code')}
            </button>
          ) : null}
        </div>
      </div>
    )
  }

  return (
    <RichPreviewContext.Provider value={scopedRichContext}>
      <ScrollArea
        inset="sheet"
        className="min-h-0 flex-1 bg-surface px-6 py-5"
        viewportClassName="text-body text-primary"
        data-pact-markdown-viewer
      >
        <div className="mx-auto max-w-3xl">
          <MessageMarkdown
            content={file.content}
            onOpenProjectFile={handleOpenTarget}
            resolveRelativePath={resolveRelativePath}
          />
        </div>
      </ScrollArea>
    </RichPreviewContext.Provider>
  )
}
