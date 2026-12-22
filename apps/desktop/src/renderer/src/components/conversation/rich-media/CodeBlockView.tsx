import { Check, Copy } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'

import { useI18n } from '../../../i18n/LocaleProvider'
import { ScrollArea } from '../../ui/ScrollArea'

interface CodeBlockViewProps {
  rawCode: string
  language?: string | undefined
  projectionStart?: number | undefined
  children: ReactNode
}

export function CodeBlockView({
  rawCode,
  language,
  projectionStart,
  children,
}: CodeBlockViewProps): React.JSX.Element {
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!copied) return undefined
    const timer = window.setTimeout(() => setCopied(false), 1500)
    return () => window.clearTimeout(timer)
  }, [copied])

  const handleCopy = (): void => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return
    void navigator.clipboard.writeText(rawCode.replace(/\n$/u, '')).then(
      () => setCopied(true),
      () => undefined,
    )
  }

  const isDiff = language === 'diff'
  const renderedContent = isDiff ? (
    <code className="language-diff block">
      <DiffLines code={rawCode} projectionStart={projectionStart} />
    </code>
  ) : (
    children
  )

  return (
    <div className="group/codeblock relative my-3">
      <ScrollArea
        as="pre"
        inset="compact"
        className="rounded-control border border-code-border bg-code-block-surface p-3 pr-10"
        viewportClassName="m-0 font-mono text-code leading-relaxed text-code-foreground [&>code]:box-decoration-slice [&>code]:rounded-none [&>code]:border-0 [&>code]:bg-transparent [&>code]:p-0 [&>code]:text-[1em] [&>code]:text-inherit [&>code]:ring-0"
      >
        {renderedContent}
      </ScrollArea>
      <button
        type="button"
        aria-label={copied ? t('message.preview.copied_code') : t('message.preview.copy_code')}
        title={copied ? t('message.preview.copied_code') : t('message.preview.copy_code')}
        onClick={handleCopy}
        className="pact-pressable absolute top-2 right-2 grid size-7 cursor-pointer place-items-center rounded-md border border-border bg-surface-raised/90 text-secondary opacity-0 shadow-xs transition-opacity duration-150 hover:text-primary focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-focus group-hover/codeblock:opacity-100 group-focus-within/codeblock:opacity-100"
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
