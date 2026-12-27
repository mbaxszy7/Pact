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
import { createElement, memo, useLayoutEffect, useMemo, useRef, type RefObject } from 'react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

import {
  isLocalImagePath,
  normalizeLocalMediaPath,
  parseComposerCommandPrefix,
  type ProjectPreviewRootScope,
  type ComposerSkillSelection,
  type CollaborationMarkdownNode,
} from '@pact/contracts'

import { markdownProjectionRehypePlugin } from '../../../../shared/message-anchor-text'
import { remarkKeepWindowsPaths } from '../../../../shared/remark-windows-paths'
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
  const decoration = useMemo(() => {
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
      const prefix = parseComposerCommandPrefix(decorationContent, selected)
      if (prefix.pact && !prefix.error) {
        const leading = decorationContent.slice(0, prefix.argumentsStart)
        const command = /(?:^|\s)\/(plan|review)(?=\s|$)/u.exec(leading)
        if (command?.[1] === prefix.pact) {
          const start = command.index + command[0].lastIndexOf('/')
          ranges.push({ name: prefix.pact, start, end: start + prefix.pact.length + 1, pact: true })
        }
      } else if (prefix.error?.startsWith('/build has been retired.')) {
        // Preserve read-only historical /build badge decoration while the Composer rejects new /build sends.
        const command = /(?:^|\s)\/build(?=\s|$)/iu.exec(
          decorationContent.slice(prefix.argumentsStart),
        )
        if (command) {
          const start = prefix.argumentsStart + command.index + command[0].lastIndexOf('/')
          ranges.push({ name: 'build', start, end: start + 6, pact: true })
        }
      }
      for (const entry of [...prefix.skills, ...selected]) {
        if (
          decorationContent.slice(entry.start, entry.end) !== `/${entry.name}` ||
          ranges.some((range) => range.start === entry.start && range.end === entry.end)
        )
          continue
        ranges.push(entry)
        // The ordinary message surface owns at most forty badges; large/complex tokens stay Markdown.
        if (ranges.length === 40) break
      }
    }
    if (ranges.length < 40) {
      for (const file of extractComposerFileMentions(decorationContent, {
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
    return { content: decorationContent, ranges: ranges.toSorted((a, b) => a.start - b.start) }
  }, [decorationContent, selectionKey])
  const isTreeMode = Boolean(tree)
  // Semantic decoration identity keeps completed text stable across callback/metadata updates.
  const markdownComponents = useMemo(
    () =>
      createMarkdownComponents(
        // oxlint-disable-next-line react/refs -- The factory stores this ref only in click handlers; it never reads current during render.
        openProjectFileRef,
        decoration,
        streaming,
        isTreeMode,
        resolveRelativePath,
      ),
    [decoration, streaming, isTreeMode, resolveRelativePath],
  )
  const remarkPlugins = useMemo(() => [remarkGfm, remarkKeepWindowsPaths], [])
  const rehypePlugins = useMemo(
    () => [markdownProjectionRehypePlugin, richMarkdownRehypePlugin],
    [],
  )
  const renderedMarkdown = useMemo(
    () =>
      tree ? (
        renderProjectionTree(tree, markdownComponents)
      ) : (
        <Markdown
          components={markdownComponents}
          remarkPlugins={remarkPlugins}
          rehypePlugins={rehypePlugins}
          skipHtml
          urlTransform={safeMarkdownUrl}
        >
          {content}
        </Markdown>
      ),
    [content, tree, markdownComponents, remarkPlugins, rehypePlugins],
  )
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

function createMarkdownComponents(
  onOpenProjectFile: RefObject<(target: ProjectFileTarget) => void>,
  decoration?: { content: string; ranges: SkillRange[] },
  streaming = false,
  isTreeMode = false,
  resolveRelativePath?: (rawPath: string) => string,
): Components {
  return {
    span: ({ node, children, ...rawProps }) => {
      const props = rawProps as Record<string, unknown>
      const inCode = props['data-pact-in-code'] === '1'
      const alertMarker = props['data-pact-alert-marker'] === '1'
      const {
        'data-pact-in-code': _inCode,
        'data-pact-alert-marker': _alertMarker,
        ...domProps
      } = props

      if (alertMarker) {
        return (
          <span aria-hidden="true" className="sr-only" {...domProps}>
            {children}
          </span>
        )
      }

      const text = typeof children === 'string' ? children : undefined
      const rawStart = node?.position?.start.offset
      const rawEnd = node?.position?.end.offset
      const rawProjStart = node?.properties['data-pact-projection-start']
      const projectionStart =
        rawProjStart !== undefined && Number.isInteger(Number(rawProjStart))
          ? Number(rawProjStart)
          : undefined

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
      const ranges = decoration.ranges.filter(
        (entry) => entry.start >= rawStart && entry.end <= rawEnd,
      )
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
          !inCode && slice.includes('$')
            ? renderTextWithKatex(slice, projectionStart + cursor)
            : null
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
              onClick={() => onOpenProjectFile.current({ path: targetPath })}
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
            <BookOpen
              aria-hidden="true"
              className="size-3.5 shrink-0 self-center"
              strokeWidth={1.75}
            />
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
    },
    a: ({ href, children }) => {
      const target = href ? projectFileTarget(href) : undefined
      if (target) {
        const isImageFile = isLocalImagePath(target.path, {
          literalPath: !/^file:/iu.test(target.path),
        })
        return (
          <button
            className="inline-flex cursor-pointer items-baseline gap-1 font-medium text-status-info-foreground underline decoration-status-info/40 underline-offset-4 hover:decoration-status-info"
            type="button"
            title={target.path}
            onClick={() => onOpenProjectFile.current(target)}
          >
            {isImageFile ? (
              <ImageIcon
                aria-hidden="true"
                className="relative top-0.5 size-3.5 shrink-0"
                strokeWidth={1.75}
              />
            ) : (
              <FileText
                aria-hidden="true"
                className="relative top-0.5 size-3.5 shrink-0"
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
          className="font-medium text-status-info-foreground underline decoration-status-info/40 underline-offset-4 hover:decoration-status-info"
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
    },
    img: ({ src, alt }) => (
      <WorkspaceImageEmbed
        src={src && resolveRelativePath ? resolveRelativePath(src) : src}
        alt={alt}
      />
    ),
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
        typeof nodeIdRaw === 'string' || typeof nodeIdRaw === 'number'
          ? String(nodeIdRaw)
          : undefined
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
        className={`box-decoration-clone rounded-[5px] bg-code-surface px-[5px] py-[0.5px] font-mono text-[0.87em] text-code-foreground ring-1 ring-inset ring-code-border/50 ${className ?? ''}`.trim()}
      >
        {children}
      </code>
    ),
    pre: ({ node, children }) => {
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
      const projectionStart = bounds?.start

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
          language={canColorDiff ? 'diff' : undefined}
          projectionStart={projectionStart}
        >
          {children}
        </CodeBlockView>
      )
    },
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
