import {
  AlertCircle,
  BookOpen,
  ExternalLink,
  FileText,
  Image as ImageIcon,
  Info,
  Lightbulb,
  OctagonAlert,
  TriangleAlert,
} from 'lucide-react'
import {
  createContext,
  createElement,
  Fragment,
  memo,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  type RefObject,
} from 'react'
import Markdown, { type Components, type ExtraProps } from 'react-markdown'
import remarkGfm from 'remark-gfm'

import {
  isLocalImagePath,
  normalizeLocalMediaPath,
  parseComposerCommandPrefix,
  type ProjectPreviewRootScope,
  type ComposerSkillSelection,
  type CollaborationMarkdownNode,
} from '@pact/contracts'
import {
  markdownProjectionRehypePlugin,
  markdownVisibleProjection,
} from '@pact/shared/message-anchor-text'
import { remarkKeepWindowsPaths } from '@pact/shared/remark-windows-paths'

import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'
import { extractComposerFileMentions, normalizeWorkspaceFilePath } from './composer-document'
import {
  MessageSelectionSurface,
  type MessageTextSelection,
  type DocumentSelectionAdapter,
} from './MessageSelectionSurface'
import { CodeBlockView } from './rich-media/CodeBlockView'
import { isFullHtmlDocument } from './rich-media/html-sandbox'
import { renderTextWithKatex } from './rich-media/KatexMath'
import { RichBlockFrame } from './rich-media/RichBlockFrame'
import { WorkspaceImageEmbed } from './rich-media/WorkspaceImageEmbed'

export interface ProjectFileTarget {
  path: string
  lineStart?: number
  lineEnd?: number
  startColumn?: number
  endColumn?: number
  expectedContentHash?: string
  commentId?: string
  quote?: string
  initialView?: 'preview' | 'code'
  rootScope?: ProjectPreviewRootScope | undefined
  /** Clamp unverified/drifted line targets on the live file instead of rejecting out-of-range lines. */
  clampLineRange?: boolean
  autoComment?: {
    findingId: string
    startLine: number
    endLine: number
    changedAfterReview?: boolean
  }
}

interface MessageMarkdownProps {
  content: string
  tree?: CollaborationMarkdownNode | undefined
  skills?: ComposerSkillSelection[] | undefined
  streaming?: boolean | undefined
  onOpenProjectFile: (target: ProjectFileTarget) => void
  messageId?: string | undefined
  onCreateComment?: ((selection: MessageTextSelection) => void) | undefined
  onAskInSideChat?: ((selection: MessageTextSelection) => void) | undefined
  independentCheckRoleSlug?: string | undefined
  onIndependentCheck?: ((selection: MessageTextSelection) => void) | undefined
  documentSelection?: DocumentSelectionAdapter | undefined
  resolveRelativePath?: ((rawPath: string) => string) | undefined
}

type AlertKind = 'note' | 'tip' | 'important' | 'warning' | 'caution'

interface HastLikeNode {
  type?: unknown
  tagName?: unknown
  value?: unknown
  properties?: Record<string, unknown> | undefined
  data?: { meta?: unknown } | undefined
  children?: HastLikeNode[] | undefined
}

const ALERT_PREFIX_PATTERN = /^(\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\r?\n)?)/u

function richMarkdownRehypePlugin() {
  return (tree: unknown): void => {
    const visit = (candidate: unknown, inCode: boolean): void => {
      if (!candidate || typeof candidate !== 'object') return
      const node = candidate as HastLikeNode
      const tag = typeof node.tagName === 'string' ? node.tagName : undefined
      const nextInCode = inCode || tag === 'code' || tag === 'pre'

      if (tag === 'code' && typeof node.data?.meta === 'string' && node.data.meta.trim()) {
        node.properties = { ...node.properties, 'data-pact-code-meta': node.data.meta.trim() }
      }
      if (tag === 'span' && inCode) {
        node.properties = { ...node.properties, 'data-pact-in-code': '1' }
      }
      if (tag === 'blockquote' && Array.isArray(node.children)) {
        annotateAlertBlockquote(node)
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) visit(child, nextInCode)
      }
    }
    visit(tree, false)
  }
}

function annotateAlertBlockquote(blockquote: HastLikeNode): void {
  const firstParagraph = blockquote.children?.find(
    (child) => child.type === 'element' && child.tagName === 'p',
  )
  if (!firstParagraph?.children?.length) return
  const firstSpan = firstParagraph.children[0]
  if (!firstSpan || firstSpan.type !== 'element' || firstSpan.tagName !== 'span') return
  const firstText = firstSpan.children?.[0]
  if (!firstText || firstText.type !== 'text' || typeof firstText.value !== 'string') return

  const match = ALERT_PREFIX_PATTERN.exec(firstText.value)
  if (!match?.[1] || !match[2]) return

  const marker = match[1]
  const kind = match[2].toLowerCase()
  const remainder = firstText.value.slice(marker.length)
  const rawStart = firstSpan.properties?.['data-pact-projection-start']
  const rawEnd = firstSpan.properties?.['data-pact-projection-end']
  const startOffset = typeof rawStart === 'number' ? rawStart : undefined
  const endOffset = typeof rawEnd === 'number' ? rawEnd : undefined

  blockquote.properties = { ...blockquote.properties, 'data-pact-alert': kind }

  const markerNode: HastLikeNode = {
    type: 'element',
    tagName: 'span',
    properties: {
      'data-pact-alert-marker': '1',
      ...(startOffset !== undefined
        ? {
            'data-pact-projection-start': startOffset,
            'data-pact-projection-end': startOffset + marker.length,
          }
        : {}),
    },
    children: [{ type: 'text', value: marker }],
  }
  const replacements: HastLikeNode[] = [markerNode]
  if (remainder.length > 0) {
    replacements.push({
      type: 'element',
      tagName: 'span',
      properties:
        startOffset !== undefined && endOffset !== undefined
          ? {
              'data-pact-projection-start': startOffset + marker.length,
              'data-pact-projection-end': endOffset,
            }
          : {},
      children: [{ type: 'text', value: remainder }],
    })
  }
  firstParagraph.children.splice(0, 1, ...replacements)
}

function isHastLikeNode(value: unknown): value is HastLikeNode {
  return Boolean(value && typeof value === 'object')
}

function findHastCodeChild(node: unknown): HastLikeNode | undefined {
  if (!isHastLikeNode(node) || !Array.isArray(node.children)) return undefined
  for (const child of node.children) {
    if (isHastLikeNode(child) && child.type === 'element' && child.tagName === 'code') {
      return child
    }
  }
  return undefined
}

function extractHastText(node: HastLikeNode | undefined): string {
  if (!node) return ''
  if (node.type === 'text' && typeof node.value === 'string') return node.value
  if (!Array.isArray(node.children)) return ''
  return node.children.map(extractHastText).join('')
}

function hasSourceAliasSpan(node: HastLikeNode | undefined): boolean {
  if (!node) return false
  if (node.properties?.['data-pact-source-start'] !== undefined) return true
  if (!Array.isArray(node.children)) return false
  return node.children.some(hasSourceAliasSpan)
}

function findProjectionSpanBounds(
  node: HastLikeNode | undefined,
): { start: number; end: number } | undefined {
  if (!node) return undefined
  let minStart: number | undefined
  let maxEnd: number | undefined
  const walk = (current: HastLikeNode): void => {
    const rawStart = current.properties?.['data-pact-projection-start']
    const rawEnd = current.properties?.['data-pact-projection-end']
    if (rawStart !== undefined && rawEnd !== undefined) {
      const s = Number(rawStart)
      const e = Number(rawEnd)
      if (Number.isInteger(s) && Number.isInteger(e)) {
        minStart = minStart === undefined ? s : Math.min(minStart, s)
        maxEnd = maxEnd === undefined ? e : Math.max(maxEnd, e)
      }
    }
    if (Array.isArray(current.children)) {
      for (const child of current.children) walk(child)
    }
  }
  walk(node)
  return minStart !== undefined && maxEnd !== undefined
    ? { start: minStart, end: maxEnd }
    : undefined
}

function extractCodeLanguage(className: unknown): string | undefined {
  const list = Array.isArray(className)
    ? className.filter((item): item is string => typeof item === 'string')
    : typeof className === 'string'
      ? className.split(/\s+/u)
      : []
  for (const token of list) {
    const match = /^language-([a-z0-9_-]+)$/iu.exec(token)
    if (match?.[1]) return match[1].toLowerCase()
  }
  return undefined
}

const REMARK_PLUGINS = [remarkGfm, remarkKeepWindowsPaths]
const REHYPE_PLUGINS = [markdownProjectionRehypePlugin, richMarkdownRehypePlugin]

interface MarkdownDecoration {
  readonly content: string
  readonly ranges: readonly SkillRange[]
}

interface MarkdownRenderContextValue {
  readonly onOpenProjectFileRef: RefObject<(target: ProjectFileTarget) => void>
  readonly decoration: MarkdownDecoration | undefined
  readonly streaming: boolean
  readonly isTreeMode: boolean
  readonly resolveRelativePath: ((rawPath: string) => string) | undefined
  readonly rawOffset: number
  readonly projectionOffset: number
}

const DEFAULT_OPEN_REF: RefObject<(target: ProjectFileTarget) => void> = {
  current: () => undefined,
}

const MarkdownRenderContext = createContext<MarkdownRenderContextValue>({
  onOpenProjectFileRef: DEFAULT_OPEN_REF,
  decoration: undefined,
  streaming: false,
  isTreeMode: false,
  resolveRelativePath: undefined,
  rawOffset: 0,
  projectionOffset: 0,
})

const MAX_BLOCK_PROJ_CACHE = 512
const MAX_BLOCK_PROJ_CACHE_BYTES = 2 * 1024 * 1024
const streamingBlockProjLenCache = new Map<string, number>()
let streamingBlockProjCacheBytes = 0

function cachedBlockProjectionLength(blockText: string): number {
  const existing = streamingBlockProjLenCache.get(blockText)
  if (existing !== undefined) {
    streamingBlockProjLenCache.delete(blockText)
    streamingBlockProjLenCache.set(blockText, existing)
    return existing
  }
  const len = markdownVisibleProjection(blockText).length
  const entryBytes = blockText.length * 2
  if (entryBytes <= MAX_BLOCK_PROJ_CACHE_BYTES) {
    while (
      streamingBlockProjLenCache.size >= MAX_BLOCK_PROJ_CACHE ||
      (streamingBlockProjLenCache.size > 0 &&
        streamingBlockProjCacheBytes + entryBytes > MAX_BLOCK_PROJ_CACHE_BYTES)
    ) {
      const oldest = streamingBlockProjLenCache.keys().next().value
      if (oldest === undefined) break
      streamingBlockProjLenCache.delete(oldest)
      streamingBlockProjCacheBytes = Math.max(0, streamingBlockProjCacheBytes - oldest.length * 2)
    }
    streamingBlockProjLenCache.set(blockText, len)
    streamingBlockProjCacheBytes += entryBytes
  }
  return len
}

interface StreamingMarkdownSlice {
  readonly text: string
  readonly rawOffset: number
  readonly projectionOffset: number
  readonly visibleLength: number
}

const CROSS_BLOCK_REF_DEF_RE = /^[ \t]{0,3}\[[^\]]+\]:/mu
const CONTINUATION_LINE_RE =
  /^(?:[ \t]+|(?:[-*+]|\d+[.)])(?:\s|$)|>|\||[=-]{2,}[ \t]*$|<!--|<[a-zA-Z/!])/u

/**
 * Splits a streaming Markdown message into immutable completed prefix blocks plus one active tail
 * block so each token only re-parses the tail while preserving exact `markdown-visible-v2` offsets.
 */
export function splitSafeStreamingBlocks(
  content: string,
  decoration: MarkdownDecoration | undefined,
): {
  readonly prefix: readonly StreamingMarkdownSlice[]
  readonly tail: {
    readonly text: string
    readonly rawOffset: number
    readonly projectionOffset: number
  }
} | null {
  if (content.length < 256) return null
  if (CROSS_BLOCK_REF_DEF_RE.test(content) || content.includes('[^')) return null

  const splitBoundaries: Array<{ readonly end: number; readonly nextStart: number }> = []
  let fenceChar: '`' | '~' | undefined
  let fenceLen = 0
  let pos = 0
  let hasHtmlBlock = false

  while (pos < content.length) {
    const nl = content.indexOf('\n', pos)
    const lineEnd = nl === -1 ? content.length : nl
    const line = content.slice(pos, lineEnd)
    const trimmedRight = line.endsWith('\r') ? line.slice(0, -1) : line

    if (fenceChar) {
      let indent = 0
      while (indent < trimmedRight.length && trimmedRight[indent] === ' ') indent += 1
      if (indent <= 3 && trimmedRight[indent] === fenceChar) {
        let run = indent
        while (run < trimmedRight.length && trimmedRight[run] === fenceChar) run += 1
        if (run - indent >= fenceLen && trimmedRight.slice(run).trim() === '') {
          fenceChar = undefined
          fenceLen = 0
        }
      }
      pos = nl === -1 ? content.length : nl + 1
      continue
    }

    let indent = 0
    while (indent < trimmedRight.length && trimmedRight[indent] === ' ') indent += 1
    if (indent <= 3) {
      const ch = trimmedRight[indent]
      if (ch === '`' || ch === '~') {
        let run = indent
        while (run < trimmedRight.length && trimmedRight[run] === ch) run += 1
        const len = run - indent
        if (len >= 3 && (ch === '~' || trimmedRight.indexOf('`', run) === -1)) {
          fenceChar = ch
          fenceLen = len
          pos = nl === -1 ? content.length : nl + 1
          continue
        }
      } else if (ch === '<') {
        hasHtmlBlock = true
      }
    }

    if (trimmedRight.trim() === '' && pos > 0 && nl !== -1) {
      // Find first non-blank line after this blank gap.
      let probe = nl + 1
      while (probe < content.length) {
        const nextNl = content.indexOf('\n', probe)
        const nextLineEnd = nextNl === -1 ? content.length : nextNl
        const nextLine = content.slice(probe, nextLineEnd).replace(/\r$/u, '')
        if (nextLine.trim() !== '') {
          if (!CONTINUATION_LINE_RE.test(nextLine)) {
            let blockEnd = pos
            while (
              blockEnd > 0 &&
              (content[blockEnd - 1] === '\n' || content[blockEnd - 1] === '\r')
            ) {
              blockEnd -= 1
            }
            if (blockEnd > 0) {
              const crossesDecoration = Boolean(
                decoration?.ranges.some(
                  (r) => r.start < nextLineEnd && r.end > blockEnd && r.start < probe,
                ),
              )
              if (!crossesDecoration) {
                splitBoundaries.push({ end: blockEnd, nextStart: probe })
              }
            }
          }
          break
        }
        probe = nextNl === -1 ? content.length : nextNl + 1
      }
    }

    pos = nl === -1 ? content.length : nl + 1
  }

  if (hasHtmlBlock || splitBoundaries.length === 0) return null

  const prefix: StreamingMarkdownSlice[] = []
  let start = 0
  while (start < content.length && (content[start] === '\n' || content[start] === '\r')) {
    start += 1
  }
  let projectionOffset = 0
  for (const boundary of splitBoundaries) {
    if (boundary.end <= start) continue
    const sliceText = content.slice(start, boundary.end)
    if (!sliceText.trim()) {
      start = boundary.nextStart
      continue
    }
    const visibleLength = cachedBlockProjectionLength(sliceText)
    prefix.push({
      text: sliceText,
      rawOffset: start,
      projectionOffset,
      visibleLength,
    })
    projectionOffset += visibleLength + 1
    start = boundary.nextStart
  }

  if (prefix.length === 0) return null
  return {
    prefix,
    tail: {
      text: content.slice(start),
      rawOffset: start,
      projectionOffset,
    },
  }
}

function computeMarkdownDecoration(
  content: string,
  selectionKey: string,
): MarkdownDecoration | undefined {
  const parsed: unknown = selectionKey ? JSON.parse(selectionKey) : []
  const selected = Array.isArray(parsed)
    ? parsed
        .filter(
          (value: unknown): value is [string, number, number] =>
            Array.isArray(value) &&
            value.length === 3 &&
            typeof value[0] === 'string' &&
            typeof value[1] === 'number' &&
            typeof value[2] === 'number',
        )
        .map(([name, start, end]) => ({ name, start, end }))
    : []
  const ranges: SkillRange[] = []
  if (selectionKey) {
    const prefix = parseComposerCommandPrefix(content, selected)
    if (prefix.pact && !prefix.error) {
      const leading = content.slice(0, prefix.argumentsStart)
      const command = /(?:^|\s)\/(plan|review)(?=\s|$)/u.exec(leading)
      if (command?.[1] === prefix.pact) {
        const start = command.index + command[0].lastIndexOf('/')
        ranges.push({ name: prefix.pact, start, end: start + prefix.pact.length + 1, pact: true })
      }
    }
    for (const entry of [...prefix.skills, ...selected]) {
      if (
        content.slice(entry.start, entry.end) !== `/${entry.name}` ||
        ranges.some((range) => range.start === entry.start && range.end === entry.end)
      )
        continue
      ranges.push(entry)
      // The ordinary message surface owns at most forty badges; large/complex tokens stay Markdown.
      if (ranges.length === 40) break
    }
  }
  if (ranges.length < 40) {
    for (const file of extractComposerFileMentions(content, {
      requireTrailingSpace: false,
      maxItems: 40 - ranges.length,
    })) {
      if (ranges.some((range) => file.start < range.end && file.end > range.start)) continue
      ranges.push({
        name: file.name,
        filePath: file.path,
        start: file.start,
        end: file.end,
      })
      if (ranges.length === 40) break
    }
  }
  if (ranges.length === 0) return undefined
  return { content, ranges: ranges.toSorted((a, b) => a.start - b.start) }
}

const StreamingMarkdownPrefixBlock = memo(function StreamingMarkdownPrefixBlock({
  text,
  rawOffset,
  projectionOffset,
  onOpenProjectFileRef,
  blockSelectionKey,
  resolveRelativePath,
}: {
  readonly text: string
  readonly rawOffset: number
  readonly projectionOffset: number
  readonly onOpenProjectFileRef: RefObject<(target: ProjectFileTarget) => void>
  readonly blockSelectionKey: string
  readonly resolveRelativePath: ((rawPath: string) => string) | undefined
}): React.JSX.Element {
  const blockDecoration = useMemo(
    () => computeMarkdownDecoration(text, blockSelectionKey),
    [text, blockSelectionKey],
  )
  const ctx = useMemo<MarkdownRenderContextValue>(
    () => ({
      onOpenProjectFileRef,
      decoration: blockDecoration,
      streaming: false,
      isTreeMode: false,
      resolveRelativePath,
      rawOffset,
      projectionOffset,
    }),
    [onOpenProjectFileRef, blockDecoration, resolveRelativePath, rawOffset, projectionOffset],
  )
  return (
    <MarkdownRenderContext.Provider value={ctx}>
      <Markdown
        components={MARKDOWN_COMPONENTS}
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        skipHtml
        urlTransform={safeMarkdownUrl}
      >
        {text}
      </Markdown>
    </MarkdownRenderContext.Provider>
  )
})

export const MessageMarkdown = memo(function MessageMarkdown({
  content,
  tree,
  skills,
  streaming = false,
  onOpenProjectFile,
  messageId,
  onCreateComment,
  onAskInSideChat,
  independentCheckRoleSlug,
  onIndependentCheck,
  documentSelection,
  resolveRelativePath,
}: MessageMarkdownProps): React.JSX.Element {
  const openProjectFileRef = useRef(onOpenProjectFile)
  useLayoutEffect(() => {
    openProjectFileRef.current = onOpenProjectFile
  }, [onOpenProjectFile])
  const decorationContent = content
  const selectionKey =
    skills === undefined
      ? ''
      : JSON.stringify(skills.map(({ name, start, end }) => [name, start, end]))
  const decoration = useMemo<MarkdownDecoration | undefined>(
    () => computeMarkdownDecoration(decorationContent, selectionKey),
    [decorationContent, selectionKey],
  )
  const isTreeMode = Boolean(tree)
  const streamingSplit = useMemo(
    () => (streaming && !tree ? splitSafeStreamingBlocks(content, decoration) : null),
    [streaming, tree, content, decoration],
  )
  const renderContextValue = useMemo<MarkdownRenderContextValue>(
    () => ({
      onOpenProjectFileRef: openProjectFileRef,
      decoration,
      streaming,
      isTreeMode,
      resolveRelativePath,
      rawOffset: streamingSplit ? streamingSplit.tail.rawOffset : 0,
      projectionOffset: streamingSplit ? streamingSplit.tail.projectionOffset : 0,
    }),
    [decoration, streaming, isTreeMode, resolveRelativePath, streamingSplit],
  )
  const renderedMarkdown = useMemo(() => {
    if (tree) {
      return (
        <MarkdownRenderContext.Provider value={renderContextValue}>
          {renderProjectionTree(tree, MARKDOWN_COMPONENTS)}
        </MarkdownRenderContext.Provider>
      )
    }
    if (streamingSplit) {
      return (
        <>
          {streamingSplit.prefix.map((block) => {
            const sepOffset = block.projectionOffset + block.visibleLength
            const blockEnd = block.rawOffset + block.text.length
            const blockSkills =
              skills === undefined
                ? undefined
                : skills
                    .filter((entry) => entry.start >= block.rawOffset && entry.end <= blockEnd)
                    .map(({ name, start, end }) => [
                      name,
                      start - block.rawOffset,
                      end - block.rawOffset,
                    ])
            const blockSelectionKey =
              blockSkills && blockSkills.length > 0 ? JSON.stringify(blockSkills) : ''
            return (
              <Fragment key={`blk-${block.rawOffset}`}>
                <StreamingMarkdownPrefixBlock
                  text={block.text}
                  rawOffset={0}
                  projectionOffset={block.projectionOffset}
                  onOpenProjectFileRef={openProjectFileRef}
                  blockSelectionKey={blockSelectionKey}
                  resolveRelativePath={resolveRelativePath}
                />
                <span
                  data-pact-projection-start={sepOffset}
                  data-pact-projection-end={sepOffset + 1}
                >
                  {'\n'}
                </span>
              </Fragment>
            )
          })}
          <MarkdownRenderContext.Provider value={renderContextValue}>
            <Markdown
              components={MARKDOWN_COMPONENTS}
              remarkPlugins={REMARK_PLUGINS}
              rehypePlugins={REHYPE_PLUGINS}
              skipHtml
              urlTransform={safeMarkdownUrl}
            >
              {streamingSplit.tail.text}
            </Markdown>
          </MarkdownRenderContext.Provider>
        </>
      )
    }
    return (
      <MarkdownRenderContext.Provider value={renderContextValue}>
        <Markdown
          components={MARKDOWN_COMPONENTS}
          remarkPlugins={REMARK_PLUGINS}
          rehypePlugins={REHYPE_PLUGINS}
          skipHtml
          urlTransform={safeMarkdownUrl}
        >
          {content}
        </Markdown>
      </MarkdownRenderContext.Provider>
    )
  }, [content, tree, streamingSplit, renderContextValue, skills, resolveRelativePath])
  return (
    <MessageSelectionSurface
      messageId={messageId}
      onCreateComment={onCreateComment}
      onAskInSideChat={onAskInSideChat}
      independentCheckRoleSlug={independentCheckRoleSlug}
      onIndependentCheck={onIndependentCheck}
      documentSelection={documentSelection}
    >
      {renderedMarkdown}
    </MessageSelectionSurface>
  )
})

function projectionComponent(
  value: unknown,
): value is React.ComponentType<Record<string, unknown>> {
  return typeof value === 'function'
}

/** Validated interpreted pages use the same typography, links and selection spans. */
function renderProjectionTree(
  node: CollaborationMarkdownNode,
  components: Components,
  key = 'root',
  inCode = false,
): React.ReactNode {
  if (node.type === 'text') return node.value ?? ''
  const nextInCode = inCode || node.tagName === 'code' || node.tagName === 'pre'
  const children = (node.children ?? []).map((child, index) => {
    const properties = child.properties
    const identity =
      properties?.['data-pact-projection-start'] !== undefined
        ? `text:${String(properties['data-pact-projection-start'])}:${String(properties['data-pact-projection-end'])}`
        : properties?.['data-pact-source-start'] !== undefined
          ? `alias:${String(properties['data-pact-source-start'])}:${String(properties['data-pact-source-end'])}`
          : properties?.['data-pact-fragment-start'] !== undefined
            ? `fragment:${String(properties['data-pact-fragment-start'])}:${String(properties['data-pact-fragment-end'])}`
            : properties?.['data-pact-node-id'] !== undefined
              ? `node:${String(properties['data-pact-node-id'])}`
              : `child:${index}`
    return renderProjectionTree(child, components, `${key}:${identity}`, nextInCode)
  })
  if (node.type === 'root') return children
  const tag = node.tagName ?? 'span'
  const props: Record<string, unknown> = { ...node.properties, key }
  if (tag === 'span' && inCode) props['data-pact-in-code'] = '1'
  if (Array.isArray(props.className)) props.className = props.className.join(' ')
  for (const property of ['href', 'src'])
    if (typeof props[property] === 'string') props[property] = safeMarkdownUrl(props[property])
  const candidate: unknown = Reflect.get(components, tag)
  const component = projectionComponent(candidate) ? candidate : undefined
  if (component) return createElement(component, { ...props, node }, ...children)
  return createElement(tag, props, ...children)
}

function MarkdownSpan({
  node,
  children,
  ...rawProps
}: React.ComponentPropsWithoutRef<'span'> & ExtraProps): React.JSX.Element {
  const { onOpenProjectFileRef, decoration, rawOffset, projectionOffset } =
    useContext(MarkdownRenderContext)
  const props = rawProps as Record<string, unknown>
  const inCode = props['data-pact-in-code'] === '1'
  const alertMarker = props['data-pact-alert-marker'] === '1'
  const {
    'data-pact-in-code': _inCode,
    'data-pact-alert-marker': _alertMarker,
    ...restDomProps
  } = props

  const rawProjStart = node?.properties?.['data-pact-projection-start']
  const rawProjEnd = node?.properties?.['data-pact-projection-end']
  const baseProjectionStart =
    rawProjStart !== undefined && Number.isInteger(Number(rawProjStart))
      ? Number(rawProjStart)
      : undefined
  const baseProjectionEnd =
    rawProjEnd !== undefined && Number.isInteger(Number(rawProjEnd))
      ? Number(rawProjEnd)
      : undefined
  const projectionStart =
    baseProjectionStart !== undefined ? baseProjectionStart + projectionOffset : undefined
  const projectionEnd =
    baseProjectionEnd !== undefined ? baseProjectionEnd + projectionOffset : undefined

  const domProps: Record<string, unknown> =
    projectionOffset > 0 && projectionStart !== undefined && projectionEnd !== undefined
      ? {
          ...restDomProps,
          'data-pact-projection-start': projectionStart,
          'data-pact-projection-end': projectionEnd,
        }
      : restDomProps

  if (alertMarker) {
    return (
      <span aria-hidden="true" className="sr-only" {...domProps}>
        {children}
      </span>
    )
  }

  const text = typeof children === 'string' ? children : undefined
  const localRawStart = node?.position?.start.offset
  const localRawEnd = node?.position?.end.offset
  const rawStart = localRawStart !== undefined ? localRawStart + rawOffset : undefined
  const rawEnd = localRawEnd !== undefined ? localRawEnd + rawOffset : undefined

  if (
    !decoration ||
    text === undefined ||
    rawStart === undefined ||
    rawEnd === undefined ||
    projectionStart === undefined ||
    decoration.content.slice(rawStart, rawEnd) !== text
  ) {
    if (!inCode && projectionStart !== undefined && text !== undefined && text.includes('$')) {
      const mathRendered = renderTextWithKatex(text, projectionStart)
      if (mathRendered) return <span>{mathRendered}</span>
    }
    return <span {...domProps}>{children}</span>
  }
  const ranges = decoration.ranges.filter((entry) => entry.start >= rawStart && entry.end <= rawEnd)
  if (!ranges.length) {
    if (!inCode && text.includes('$')) {
      const mathRendered = renderTextWithKatex(text, projectionStart)
      if (mathRendered) return <span>{mathRendered}</span>
    }
    return <span {...domProps}>{children}</span>
  }
  let cursor = 0
  const parts: React.ReactNode[] = []
  const plain = (end: number): void => {
    if (end <= cursor) return
    const slice = text.slice(cursor, end)
    const mathRendered =
      !inCode && slice.includes('$') ? renderTextWithKatex(slice, projectionStart + cursor) : null
    if (mathRendered) {
      parts.push(<span key={`text-${cursor}`}>{mathRendered}</span>)
    } else {
      parts.push(
        <span
          key={`text-${cursor}`}
          data-pact-projection-start={projectionStart + cursor}
          data-pact-projection-end={projectionStart + end}
        >
          {slice}
        </span>,
      )
    }
    cursor = end
  }
  for (const entry of ranges) {
    const start = entry.start - rawStart
    if (start < cursor) continue
    plain(start)
    const end = entry.end - rawStart
    if (entry.filePath) {
      const targetPath = normalizeWorkspaceFilePath(entry.filePath)
      const nameOffset = end - entry.name.length
      parts.push(
        <button
          key={`file-${start}`}
          type="button"
          title={targetPath}
          onClick={() => onOpenProjectFileRef.current({ path: targetPath })}
          className="mx-0.5 inline-flex max-w-full cursor-pointer items-baseline gap-0.5 rounded-md border border-border bg-surface-raised px-1.5 py-0.5 align-baseline font-mono text-caption font-medium leading-normal text-status-info-foreground transition-colors hover:border-focus focus-visible:outline-2 focus-visible:outline-focus"
        >
          <span
            aria-hidden="true"
            className="text-[0px]"
            data-pact-projection-start={projectionStart + start}
            data-pact-projection-end={projectionStart + nameOffset}
          >
            {text.slice(start, nameOffset)}
          </span>
          <span
            data-pact-projection-start={projectionStart + nameOffset}
            data-pact-projection-end={projectionStart + end}
            className="truncate"
          >
            {entry.name}
          </span>
        </button>,
      )
      cursor = end
      continue
    }
    parts.push(
      <span
        key={`skill-${start}`}
        title={`${entry.pact ? 'Pact' : 'Skill'} · ${entry.name}`}
        data-pact-command={entry.pact ? entry.name : undefined}
        className={`relative mx-0.5 inline-flex max-w-full items-baseline gap-1.5 rounded-control border border-border/60 ${entry.pact ? 'bg-surface-muted' : 'bg-surface-raised/50'} px-2 py-0.5 align-baseline text-caption font-medium leading-normal text-primary`}
      >
        <BookOpen aria-hidden="true" className="size-3.5 shrink-0 self-center" strokeWidth={1.75} />
        <span
          className={
            entry.pact ? "min-w-0 break-all before:content-['pact:']" : 'min-w-0 break-all'
          }
        >
          <span
            aria-hidden="true"
            className="text-[0px]"
            data-pact-projection-start={projectionStart + start}
            data-pact-projection-end={projectionStart + start + 1}
          >
            /
          </span>
          <span
            data-pact-projection-start={projectionStart + start + 1}
            data-pact-projection-end={projectionStart + end}
          >
            {text.slice(start + 1, end)}
          </span>
        </span>
      </span>,
    )
    cursor = end
  }
  plain(text.length)
  return <span>{parts}</span>
}

function MarkdownAnchor({
  href,
  children,
}: {
  href?: string | undefined
  children?: React.ReactNode
}): React.JSX.Element {
  const { onOpenProjectFileRef } = useContext(MarkdownRenderContext)
  const target = href ? projectFileTarget(href) : undefined
  if (target) {
    const isImageFile = isLocalImagePath(target.path, {
      literalPath: !/^file:/iu.test(target.path),
    })
    return (
      <button
        className="inline cursor-pointer text-left font-medium text-status-info-foreground underline decoration-status-info/40 underline-offset-4 [overflow-wrap:anywhere] hover:decoration-status-info focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        type="button"
        title={target.path}
        onClick={() => onOpenProjectFileRef.current(target)}
      >
        {isImageFile ? (
          <ImageIcon
            aria-hidden="true"
            className="mr-1 inline-block size-3.5 align-[-0.18em]"
            strokeWidth={1.75}
          />
        ) : (
          <FileText
            aria-hidden="true"
            className="mr-1 inline-block size-3.5 align-[-0.18em]"
            strokeWidth={1.75}
          />
        )}
        <span>{children}</span>
      </button>
    )
  }
  const isWebLink = href !== undefined && /^https?:/iu.test(href)
  return (
    <a
      className="font-medium text-status-info-foreground underline decoration-status-info/40 underline-offset-4 [overflow-wrap:anywhere] hover:decoration-status-info"
      href={href}
      title={isWebLink ? href : undefined}
      rel="noreferrer"
      target="_blank"
    >
      {children}
      {isWebLink && (
        <ExternalLink
          aria-hidden="true"
          className="relative -top-px ml-1 inline-block size-3.5 align-middle"
          strokeWidth={1.75}
        />
      )}
    </a>
  )
}

function MarkdownImage({
  src,
  alt,
}: {
  src?: string | undefined
  alt?: string | undefined
}): React.JSX.Element {
  const { resolveRelativePath } = useContext(MarkdownRenderContext)
  return (
    <WorkspaceImageEmbed
      src={src && resolveRelativePath ? resolveRelativePath(src) : src}
      alt={alt}
    />
  )
}

function MarkdownPre({
  node,
  children,
}: {
  node?: unknown
  children?: React.ReactNode
}): React.JSX.Element {
  const { streaming, isTreeMode, projectionOffset } = useContext(MarkdownRenderContext)
  const hastNode = isHastLikeNode(node) ? node : undefined
  const codeNode = findHastCodeChild(node)
  const language = extractCodeLanguage(codeNode?.properties?.className)
  const rawMeta: unknown =
    codeNode?.properties?.['data-pact-code-meta'] ??
    (codeNode?.data && typeof codeNode.data === 'object'
      ? Reflect.get(codeNode.data, 'meta')
      : undefined)
  const meta = typeof rawMeta === 'string' ? rawMeta : ''
  const rawCode = extractHastText(codeNode ?? hastNode)
  const bounds = findProjectionSpanBounds(codeNode ?? hastNode)
  const projectionStart = bounds !== undefined ? bounds.start + projectionOffset : undefined

  // Paginated CollaborationDocumentView (`tree` mode) clones `<pre>` across 4096-char page
  // boundaries and may contain aliased `data-pact-source-start` spans; keep raw code flow intact.
  if (!isTreeMode) {
    if (language === 'html' && /(?:^|\s)preview(?:\s|$)/iu.test(meta)) {
      return (
        <RichBlockFrame
          kind="html"
          code={rawCode}
          languageLabel="html preview"
          defaultView="preview"
          streaming={streaming}
          codeChildren={children}
        />
      )
    }
    if (language === 'html' && isFullHtmlDocument(rawCode)) {
      return (
        <RichBlockFrame
          kind="html"
          code={rawCode}
          languageLabel="html"
          defaultView="code"
          streaming={streaming}
          codeChildren={children}
        />
      )
    }
    if (language === 'mermaid') {
      return (
        <RichBlockFrame
          kind="mermaid"
          code={rawCode}
          languageLabel="mermaid"
          defaultView="preview"
          streaming={streaming}
          codeChildren={children}
        />
      )
    }
    if (language === 'chart') {
      return (
        <RichBlockFrame
          kind="chart"
          code={rawCode}
          languageLabel="chart"
          defaultView="preview"
          streaming={streaming}
          codeChildren={children}
        />
      )
    }
    if (language === 'svg') {
      return (
        <RichBlockFrame
          kind="svg"
          code={rawCode}
          languageLabel="svg"
          defaultView="preview"
          streaming={streaming}
          codeChildren={children}
        />
      )
    }
  }
  const canColorDiff =
    language === 'diff' &&
    !isTreeMode &&
    !hasSourceAliasSpan(codeNode ?? hastNode) &&
    (!bounds || bounds.end - bounds.start === rawCode.length)
  return (
    <CodeBlockView
      rawCode={rawCode}
      language={language}
      highlightDiff={canColorDiff}
      projectionStart={projectionStart}
    >
      {children}
    </CodeBlockView>
  )
}

const MARKDOWN_COMPONENTS: Components = {
  span: MarkdownSpan,
  a: MarkdownAnchor,
  img: MarkdownImage,
  h1: ({ children }) => (
    <h1 className="mb-2 mt-4 text-subtitle font-semibold tracking-[-0.015em] text-balance">
      {children}
    </h1>
  ),
  h2: ({ children }) => (
    <h2 className="mb-2 mt-4 text-heading font-semibold tracking-[-0.01em] text-balance">
      {children}
    </h2>
  ),
  h3: ({ children }) => (
    <h3 className="mb-1 mt-3 text-body font-semibold leading-[1.42]">{children}</h3>
  ),
  p: ({ children }) => (
    <p className="my-[11px] leading-[1.66] text-pretty first:mt-0 last:mb-0 dark:leading-[1.7]">
      {children}
    </p>
  ),
  ul: ({ children }) => <ul className="my-[11px] list-disc space-y-[7px] pl-5">{children}</ul>,
  ol: ({ children, start }) => (
    <ol start={start} className="my-[11px] list-decimal space-y-[7px] pl-5">
      {children}
    </ol>
  ),
  li: ({ children }) => <li className="pl-0.5 leading-[1.64] dark:leading-[1.68]">{children}</li>,
  blockquote: ({ node, children, ...props }) => {
    const alertAttr = (props as Record<string, unknown>)['data-pact-alert']
    const alertKind =
      alertAttr === 'note' ||
      alertAttr === 'tip' ||
      alertAttr === 'important' ||
      alertAttr === 'warning' ||
      alertAttr === 'caution'
        ? alertAttr
        : undefined
    if (alertKind) {
      return <AlertBlockquote kind={alertKind}>{children}</AlertBlockquote>
    }
    const nodeIdRaw = node?.properties?.['data-pact-node-id']
    const nodeId =
      typeof nodeIdRaw === 'string' || typeof nodeIdRaw === 'number' ? String(nodeIdRaw) : undefined
    return (
      <blockquote
        data-pact-node-id={nodeId}
        className="my-3 border-l border-border-strong pl-3 text-secondary"
      >
        {children}
      </blockquote>
    )
  },
  code: ({ className, children }) => (
    <code
      className={`box-decoration-clone rounded-[5px] bg-code-surface px-[5px] py-[0.5px] font-mono text-[0.87em] text-code-foreground ring-1 ring-inset ring-code-border/50 [overflow-wrap:anywhere] ${className ?? ''}`.trim()}
    >
      {children}
    </code>
  ),
  pre: MarkdownPre,
  table: ({ children }) => (
    <ScrollArea axis="x" inset="compact" className="my-3 rounded-control border border-border">
      <table className="w-full border-collapse text-left text-caption">{children}</table>
    </ScrollArea>
  ),
  th: ({ children }) => (
    <th className="border-b border-border bg-code-surface px-3 py-2 font-medium text-primary">
      {children}
    </th>
  ),
  td: ({ children }) => <td className="border-b border-border px-3 py-2">{children}</td>,
  hr: () => <hr className="my-4 border-0 border-t border-border" />,
}

const ALERT_STYLES: Record<
  AlertKind,
  { border: string; bg: string; title: string; icon: typeof Info }
> = {
  note: {
    border: 'border-l-status-info',
    bg: 'bg-status-info-muted/45',
    title: 'text-status-info-foreground',
    icon: Info,
  },
  tip: {
    border: 'border-l-status-ready',
    bg: 'bg-status-ready-muted/45',
    title: 'text-status-ready-foreground',
    icon: Lightbulb,
  },
  important: {
    border: 'border-l-focus',
    bg: 'bg-accent-soft',
    title: 'text-focus',
    icon: AlertCircle,
  },
  warning: {
    border: 'border-l-status-warning',
    bg: 'bg-status-warning-muted/45',
    title: 'text-status-warning-foreground',
    icon: TriangleAlert,
  },
  caution: {
    border: 'border-l-status-danger',
    bg: 'bg-status-danger-muted/45',
    title: 'text-status-danger-foreground',
    icon: OctagonAlert,
  },
}

function AlertBlockquote({
  kind,
  children,
}: {
  kind: AlertKind
  children: React.ReactNode
}): React.JSX.Element {
  const { t } = useI18n()
  const style = ALERT_STYLES[kind]
  const Icon = style.icon
  const label =
    kind === 'note'
      ? t('message.preview.alert_note')
      : kind === 'tip'
        ? t('message.preview.alert_tip')
        : kind === 'important'
          ? t('message.preview.alert_important')
          : kind === 'warning'
            ? t('message.preview.alert_warning')
            : t('message.preview.alert_caution')

  return (
    <blockquote
      data-pact-alert={kind}
      className={`my-3 rounded-r-card border border-border border-l-3 ${style.border} ${style.bg} px-3.5 py-2.5 text-primary`}
    >
      <div className={`mb-1 flex items-center gap-1.5 text-caption font-semibold ${style.title}`}>
        <Icon aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={2} />
        <span>{label}</span>
      </div>
      <div className="text-body text-primary [&>p:first-child]:mt-0 [&>p:last-child]:mb-0">
        {children}
      </div>
    </blockquote>
  )
}

interface SkillRange {
  name: string
  start: number
  end: number
  pact?: boolean
  filePath?: string
}

function safeMarkdownUrl(url: string): string {
  if (/^[a-z]:(?:[\\/]|%5c)/iu.test(url)) return url.replace(/%5c/giu, '\\')
  if (/^(https?:|mailto:|file:)/iu.test(url)) return url
  if (/^sandbox:\/(?:$|[^/]|\/\/)/iu.test(url)) return url
  if (/^[a-z][a-z\d+.-]*:/iu.test(url)) return ''
  return url
}

function projectFileTarget(href: string): ProjectFileTarget | undefined {
  if (/^(https?|mailto):/iu.test(href) || href.startsWith('#')) return undefined
  if (
    /^[a-z][a-z\d+.-]*:/iu.test(href) &&
    !/^(?:file|sandbox):/iu.test(href) &&
    !/^[a-z]:(?:[\\/]|%5c)/iu.test(href)
  ) {
    return undefined
  }
  const hashIndex = href.lastIndexOf('#')
  let path = hashIndex >= 0 ? href.slice(0, hashIndex) : href
  if (!path) return undefined
  let hash: string
  try {
    hash = decodeURIComponent(hashIndex >= 0 ? href.slice(hashIndex + 1) : '')
  } catch {
    return undefined
  }
  const range = /^L(\d+)(?:-L?(\d+))?$/u.exec(hash)
  if (hash && !range) return undefined
  const suffixRange = hash ? undefined : /^(.*):(\d+)(?::\d+)?(?:-(\d+))?$/u.exec(path)
  if (suffixRange?.[1]) path = suffixRange[1]
  if (/^sandbox:/iu.test(path)) {
    const normalizedSandbox = normalizeLocalMediaPath(path, {
      allowFileUrl: false,
      allowSandboxUrl: true,
    })
    if (!normalizedSandbox) return undefined
    path = normalizedSandbox
  } else {
    try {
      // Utility decodes file URLs with the host platform's native path rules.
      if (!/^file:/iu.test(path)) path = decodeURIComponent(path)
    } catch {
      // Keep raw local paths containing literal `%` characters (e.g. `100%.png`).
    }
  }
  const lineStart = range?.[1]
    ? Number(range[1])
    : suffixRange?.[2]
      ? Number(suffixRange[2])
      : undefined
  const lineEnd = range?.[2]
    ? Number(range[2])
    : suffixRange?.[3]
      ? Number(suffixRange[3])
      : lineStart
  return {
    path,
    ...(lineStart ? { lineStart } : {}),
    ...(lineEnd ? { lineEnd } : {}),
  }
}
