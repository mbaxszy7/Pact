import { BookOpen, ExternalLink, FileText } from 'lucide-react'
import { createElement, memo, useLayoutEffect, useMemo, useRef, type RefObject } from 'react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

import {
  parseComposerCommandPrefix,
  type SkillSelection,
  type CollaborationMarkdownNode,
} from '@pact/contracts'

import { markdownProjectionRehypePlugin } from '../../../../shared/message-anchor-text'
import { extractComposerFileMentions, normalizeWorkspaceFilePath } from './composer-document'
import {
  MessageSelectionSurface,
  type MessageTextSelection,
  type DocumentSelectionAdapter,
} from './MessageSelectionSurface'

export interface ProjectFileTarget {
  path: string
  lineStart?: number
  lineEnd?: number
  startColumn?: number
  endColumn?: number
  expectedContentHash?: string
  commentId?: string
  quote?: string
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
  skills?: SkillSelection[] | undefined
  onOpenProjectFile: (target: ProjectFileTarget) => void
  messageId?: string | undefined
  onCreateComment?: ((selection: MessageTextSelection) => void) | undefined
  onAskInSideChat?: ((selection: MessageTextSelection) => void) | undefined
  documentSelection?: DocumentSelectionAdapter | undefined
}

export const MessageMarkdown = memo(function MessageMarkdown({
  content,
  tree,
  skills,
  onOpenProjectFile,
  messageId,
  onCreateComment,
  onAskInSideChat,
  documentSelection,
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
  // Semantic decoration identity keeps completed text stable across callback/metadata updates.
  const markdownComponents = useMemo(
    // oxlint-disable-next-line react/refs -- The factory stores this ref only in click handlers; it never reads current during render.
    () => createMarkdownComponents(openProjectFileRef, decoration),
    [decoration],
  )
  const remarkPlugins = useMemo(() => [remarkGfm], [])
  const rehypePlugins = useMemo(() => [markdownProjectionRehypePlugin], [])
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
): React.ReactNode {
  if (node.type === 'text') return node.value ?? ''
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
    return renderProjectionTree(child, components, `${key}:${identity}`)
  })
  if (node.type === 'root') return children
  const tag = node.tagName ?? 'span'
  const props: Record<string, unknown> = { ...node.properties, key }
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
): Components {
  return {
    span: ({ node, children, ...props }) => {
      const text = typeof children === 'string' ? children : undefined
      const rawStart = node?.position?.start.offset
      const rawEnd = node?.position?.end.offset
      const projectionStart = Number(node?.properties['data-pact-projection-start'])
      if (
        !decoration ||
        text === undefined ||
        rawStart === undefined ||
        rawEnd === undefined ||
        !Number.isInteger(projectionStart) ||
        decoration.content.slice(rawStart, rawEnd) !== text
      )
        return <span {...props}>{children}</span>
      const ranges = decoration.ranges.filter(
        (entry) => entry.start >= rawStart && entry.end <= rawEnd,
      )
      if (!ranges.length) return <span {...props}>{children}</span>
      let cursor = 0
      const parts: React.ReactNode[] = []
      const plain = (end: number): void => {
        if (end > cursor)
          parts.push(
            <span
              key={`text-${cursor}`}
              data-pact-projection-start={projectionStart + cursor}
              data-pact-projection-end={projectionStart + end}
            >
              {text.slice(cursor, end)}
            </span>,
          )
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
        return (
          <button
            className="inline-flex items-baseline gap-1 font-medium text-status-info-foreground underline decoration-status-info/40 underline-offset-4 hover:decoration-status-info"
            type="button"
            title={target.path}
            onClick={() => onOpenProjectFile.current(target)}
          >
            <FileText
              aria-hidden="true"
              className="relative top-0.5 size-3.5 shrink-0"
              strokeWidth={1.75}
            />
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
    h1: ({ children }) => <h1 className="mb-2 mt-4 text-subtitle font-medium">{children}</h1>,
    h2: ({ children }) => <h2 className="mb-2 mt-4 text-body font-medium">{children}</h2>,
    h3: ({ children }) => <h3 className="mb-1 mt-3 text-body font-medium">{children}</h3>,
    p: ({ children }) => <p className="my-2 leading-[1.65] first:mt-0 last:mb-0">{children}</p>,
    ul: ({ children }) => <ul className="my-2 list-disc space-y-1 pl-5">{children}</ul>,
    ol: ({ children, start }) => (
      <ol start={start} className="my-2 list-decimal space-y-1 pl-5">
        {children}
      </ol>
    ),
    li: ({ children }) => <li className="pl-0.5 leading-[1.65]">{children}</li>,
    blockquote: ({ children }) => (
      <blockquote className="my-3 border-l border-border-strong pl-3 text-secondary">
        {children}
      </blockquote>
    ),
    code: ({ className, children }) => (
      <code
        className={`box-decoration-clone rounded-[5px] bg-code-surface px-[5px] py-[1px] font-mono text-[0.875em] text-code-foreground ring-1 ring-inset ring-code-border ${className ?? ''}`.trim()}
      >
        {children}
      </code>
    ),
    pre: ({ children }) => (
      <pre className="my-3 overflow-auto rounded-control border border-code-border bg-code-block-surface p-3 font-mono text-code leading-relaxed text-code-foreground [&>code]:box-decoration-slice [&>code]:rounded-none [&>code]:border-0 [&>code]:bg-transparent [&>code]:p-0 [&>code]:text-[1em] [&>code]:text-inherit [&>code]:ring-0">
        {children}
      </pre>
    ),
    table: ({ children }) => (
      <div className="my-3 overflow-auto rounded-control border border-border">
        <table className="w-full border-collapse text-left text-caption">{children}</table>
      </div>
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

interface SkillRange {
  name: string
  start: number
  end: number
  pact?: boolean
  filePath?: string
}

function safeMarkdownUrl(url: string): string {
  if (/^[a-z]:[\\/]/iu.test(url)) return url
  if (/^(https?:|mailto:|file:)/iu.test(url)) return url
  if (/^[a-z][a-z\d+.-]*:/iu.test(url)) return ''
  return url
}

function projectFileTarget(href: string): ProjectFileTarget | undefined {
  if (/^(https?|mailto):/iu.test(href) || href.startsWith('#')) return undefined
  if (/^[a-z][a-z\d+.-]*:/iu.test(href) && !/^file:/iu.test(href) && !/^[a-z]:[\\/]/iu.test(href)) {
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
  try {
    // Utility decodes file URLs with the host platform's native path rules.
    if (!/^file:/iu.test(path)) path = decodeURIComponent(path)
  } catch {
    return undefined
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
