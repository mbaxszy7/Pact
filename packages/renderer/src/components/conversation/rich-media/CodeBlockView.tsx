import { Check, Copy, WrapText } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { useI18n } from '../../../i18n/LocaleProvider'
import { ScrollArea } from '../../ui/ScrollArea'

const WRAP_SCAN_MAX_CHARS = 4096
const BOX_DRAWING_RE = /[\u2500-\u259F]/u
const ASCII_BOX_BORDER_RE = /^[ \t]*\+[-=+]{3,}\+[ \t]*$/gmu

/**
 * Determines whether a fenced code block in a message should soft-wrap by default.
 * Chat reading surfaces wrap by default so prose drafts, commands, and long code lines
 * stay readable without hidden horizontal clipping, while alignment-sensitive blocks
 * (`diff`/`patch`, box-drawing diagrams, and ASCII bordered tables) stay unwrapped.
 */
export function shouldDefaultWrapCodeBlock(language: string | undefined, rawCode: string): boolean {
  const normalized = language?.trim().toLowerCase()
  if (normalized === 'diff' || normalized === 'patch') return false
  const sample =
    rawCode.length > WRAP_SCAN_MAX_CHARS ? rawCode.slice(0, WRAP_SCAN_MAX_CHARS) : rawCode
  if (BOX_DRAWING_RE.test(sample)) return false
  ASCII_BOX_BORDER_RE.lastIndex = 0
  let borderMatches = 0
  while (ASCII_BOX_BORDER_RE.exec(sample) !== null) {
    borderMatches += 1
    if (borderMatches >= 2) return false
  }
  return true
}

interface CodeBlockViewProps {
  rawCode: string
  language?: string | undefined
  highlightDiff?: boolean | undefined
  projectionStart?: number | undefined
  children: ReactNode
}

export function CodeBlockView({
  rawCode,
  language,
  highlightDiff,
  projectionStart,
  children,
}: CodeBlockViewProps): React.JSX.Element {
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)
  const defaultWrapped = useMemo(
    () => shouldDefaultWrapCodeBlock(language, rawCode),
    [language, rawCode],
  )
  const [wrapOverride, setWrapOverride] = useState<boolean | undefined>(undefined)
  const wrapped = wrapOverride ?? defaultWrapped
  const viewportRef = useRef<HTMLPreElement | null>(null)
  const [hasRightOverflow, setHasRightOverflow] = useState(false)

  useEffect(() => {
    if (!copied) return undefined
    const timer = window.setTimeout(() => setCopied(false), 1500)
    return () => window.clearTimeout(timer)
  }, [copied])

  useEffect(() => {
    if (wrapped) return undefined
    const viewport = viewportRef.current
    if (!viewport) return undefined

    let frame: number | undefined
    const scheduleUpdate = (): void => {
      if (frame !== undefined) return
      frame = window.requestAnimationFrame(() => {
        frame = undefined
        const next = viewport.scrollWidth - viewport.clientWidth - viewport.scrollLeft > 2
        setHasRightOverflow((prev) => (prev === next ? prev : next))
      })
    }

    scheduleUpdate()
    viewport.addEventListener('scroll', scheduleUpdate, { passive: true })
    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(scheduleUpdate)
      observer.observe(viewport)
    }
    return () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame)
      viewport.removeEventListener('scroll', scheduleUpdate)
      observer?.disconnect()
    }
  }, [wrapped])

  useEffect(() => {
    if (wrapped) return undefined
    const viewport = viewportRef.current
    if (!viewport) return undefined
    const hasContent = rawCode.length > 0
    const frame = window.requestAnimationFrame(() => {
      const next =
        hasContent && viewport.scrollWidth - viewport.clientWidth - viewport.scrollLeft > 2
      setHasRightOverflow((prev) => (prev === next ? prev : next))
    })
    return () => window.cancelAnimationFrame(frame)
  }, [wrapped, rawCode])

  const handleCopy = (): void => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return
    void navigator.clipboard.writeText(rawCode.replace(/\n$/u, '')).then(
      () => setCopied(true),
      () => undefined,
    )
  }

  const isDiff = highlightDiff ?? language === 'diff'
  const renderedContent = isDiff ? (
    <code className={`language-diff block ${wrapped ? 'w-full' : 'min-w-full w-max'}`}>
      <DiffLines code={rawCode} projectionStart={projectionStart} />
    </code>
  ) : (
    children
  )

  const wrapLabel = wrapped ? t('message.preview.unwrap_code') : t('message.preview.wrap_code')

  return (
    <div
      className="group/codeblock relative my-3"
      data-pact-code-wrap={wrapped ? 'on' : 'off'}
      data-pact-code-language={language || undefined}
    >
      <ScrollArea
        as="pre"
        axis="x"
        inset="compact"
        autoHide="leave"
        viewportRef={viewportRef}
        className="rounded-control border border-code-border bg-code-block-surface p-3 [@media(hover:none)]:pr-16"
        viewportClassName={`m-0 font-mono text-code leading-relaxed text-code-foreground [&>code]:box-decoration-slice [&>code]:rounded-none [&>code]:border-0 [&>code]:bg-transparent [&>code]:p-0 [&>code]:text-[1em] [&>code]:text-inherit [&>code]:ring-0 ${
          wrapped
            ? 'whitespace-pre-wrap [overflow-wrap:anywhere] [&>code]:whitespace-pre-wrap [&>code]:[overflow-wrap:anywhere]'
            : 'whitespace-pre [&>code]:whitespace-pre [&>code]:[overflow-wrap:normal]'
        }`}
      >
        {renderedContent}
      </ScrollArea>
      {!wrapped && hasRightOverflow ? (
        <div
          aria-hidden="true"
          data-pact-code-overflow="right"
          className="pointer-events-none absolute inset-y-px right-px w-7 rounded-r-[calc(var(--radius-control)-1px)] bg-gradient-to-l from-code-block-surface via-code-block-surface/80 to-transparent forced-colors:hidden"
        />
      ) : null}
      <div className="absolute top-1.5 right-1.5 z-10 inline-flex items-center gap-0.5 rounded-md border border-border bg-surface-raised/92 p-0.5 opacity-0 shadow-xs transition-opacity duration-150 has-[:focus-visible]:opacity-100 group-hover/codeblock:opacity-100 [@media(hover:none)]:opacity-100">
        <button
          type="button"
          aria-pressed={wrapped}
          aria-label={wrapLabel}
          title={wrapLabel}
          onClick={() => setWrapOverride(!wrapped)}
          className={`pact-pressable grid size-6 cursor-pointer place-items-center rounded-[5px] transition-colors focus-visible:outline-2 focus-visible:outline-focus ${
            wrapped
              ? 'bg-accent-soft text-focus hover:bg-accent-soft/85'
              : 'text-secondary hover:bg-row-hover hover:text-primary'
          }`}
        >
          <WrapText aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
        </button>
        <button
          type="button"
          aria-label={copied ? t('message.preview.copied_code') : t('message.preview.copy_code')}
          title={copied ? t('message.preview.copied_code') : t('message.preview.copy_code')}
          onClick={handleCopy}
          className="pact-pressable grid size-6 cursor-pointer place-items-center rounded-[5px] text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
        >
          {copied ? (
            <Check
              aria-hidden="true"
              className="size-3.5 text-status-ready-foreground"
              strokeWidth={2}
            />
          ) : (
            <Copy aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
          )}
        </button>
      </div>
    </div>
  )
}

function buildDiffLines(code: string): Array<{
  text: string
  start: number
  end: number
  kind: 'add' | 'remove' | 'hunk' | 'context'
}> {
  const parts = code.split(/(?<=\n)/u)
  const items: Array<{
    text: string
    start: number
    end: number
    kind: 'add' | 'remove' | 'hunk' | 'context'
  }> = []
  let offset = 0
  for (const line of parts) {
    const start = offset
    offset += line.length
    const isAdd = line.startsWith('+') && !line.startsWith('+++')
    const isRemove = line.startsWith('-') && !line.startsWith('---')
    const isHunk = line.startsWith('@@')
    items.push({
      text: line,
      start,
      end: offset,
      kind: isAdd ? 'add' : isRemove ? 'remove' : isHunk ? 'hunk' : 'context',
    })
  }
  return items
}

function DiffLines({
  code,
  projectionStart,
}: {
  code: string
  projectionStart?: number | undefined
}): React.JSX.Element {
  const items = buildDiffLines(code)
  return (
    <>
      {items.map((item) => {
        const lineClass =
          item.kind === 'add'
            ? 'block -mx-3 bg-diff-added/75 px-3 text-diff-added-foreground'
            : item.kind === 'remove'
              ? 'block -mx-3 bg-diff-removed/75 px-3 text-diff-removed-foreground'
              : item.kind === 'hunk'
                ? 'block -mx-3 bg-surface-muted/60 px-3 font-medium text-status-info-foreground'
                : 'block'
        return (
          <span
            key={item.start}
            className={lineClass}
            data-pact-diff-line={item.kind}
            data-pact-projection-start={
              projectionStart !== undefined ? projectionStart + item.start : undefined
            }
            data-pact-projection-end={
              projectionStart !== undefined ? projectionStart + item.end : undefined
            }
          >
            {item.text}
          </span>
        )
      })}
    </>
  )
}
