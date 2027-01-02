import { useLayoutEffect, useRef } from 'react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

import { useI18n } from '../../../i18n/LocaleProvider'

export type LeadInstructionsViewMode = 'write' | 'preview'

export const LEAD_INSTRUCTIONS_PREVIEW_MAX_BYTES = 32 * 1024

export interface MarkdownShortcutInput {
  readonly value: string
  readonly selectionStart: number
  readonly selectionEnd: number
  readonly key: string
  readonly shiftKey: boolean
  readonly metaKey: boolean
  readonly ctrlKey: boolean
  readonly altKey: boolean
  readonly isComposing: boolean
}

export interface MarkdownShortcutResult {
  readonly value: string
  readonly selectionStart: number
  readonly selectionEnd: number
}

const UNORDERED_LIST_LINE_RE = /^(\s*)([-*+])(\s+\[[ xX]\])?(\s+)(.*)$/u
const ORDERED_LIST_LINE_RE = /^(\s*)(\d+)\.(\s+)(.*)$/u
const ANY_LIST_PREFIX_RE = /^\s*(?:[-*+]|\d+\.)\s/u
const SAFE_EXTERNAL_HREF_RE = /^https?:\/\//iu

function isSingleStarNotDouble(value: string, start: number, end: number): boolean {
  const beforeIsStar = start >= 1 && value[start - 1] === '*'
  const beforeTwoStars = start >= 2 && value[start - 2] === '*'
  const afterIsStar = value[end] === '*'
  const afterTwoStars = value[end + 1] === '*'
  if (!beforeIsStar || !afterIsStar) return false
  if (beforeTwoStars && afterTwoStars) {
    // Allow unwrapping triple-star `***text***` (bold+italic), reject plain bold `**text**`.
    return start >= 3 && value[start - 3] === '*' && value[end + 2] === '*'
  }
  return !beforeTwoStars && !afterTwoStars
}

function toggleInlineWrapper(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  wrap: '**' | '*' | '`',
): MarkdownShortcutResult {
  const wLen = wrap.length
  const hasOuterWrap =
    wrap === '*'
      ? isSingleStarNotDouble(value, selectionStart, selectionEnd)
      : selectionStart >= wLen &&
        value.slice(selectionStart - wLen, selectionStart) === wrap &&
        value.slice(selectionEnd, selectionEnd + wLen) === wrap

  if (hasOuterWrap) {
    return {
      value:
        value.slice(0, selectionStart - wLen) +
        value.slice(selectionStart, selectionEnd) +
        value.slice(selectionEnd + wLen),
      selectionStart: selectionStart - wLen,
      selectionEnd: selectionEnd - wLen,
    }
  }

  const selected = value.slice(selectionStart, selectionEnd)
  const hasInnerWrap =
    selected.length >= wLen * 2 &&
    selected.startsWith(wrap) &&
    selected.endsWith(wrap) &&
    (wrap !== '*' ||
      !selected.startsWith('**') ||
      !selected.endsWith('**') ||
      (selected.startsWith('***') && selected.endsWith('***')))

  if (hasInnerWrap) {
    const inner = selected.slice(wLen, selected.length - wLen)
    return {
      value: value.slice(0, selectionStart) + inner + value.slice(selectionEnd),
      selectionStart,
      selectionEnd: selectionStart + inner.length,
    }
  }

  return {
    value: value.slice(0, selectionStart) + wrap + selected + wrap + value.slice(selectionEnd),
    selectionStart: selectionStart + wLen,
    selectionEnd: selectionEnd + wLen,
  }
}

function applyListOrBlockIndent(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  outdent: boolean,
): MarkdownShortcutResult {
  const blockStart = selectionStart === 0 ? 0 : value.lastIndexOf('\n', selectionStart - 1) + 1
  const endSearchFrom =
    selectionEnd > selectionStart && value[selectionEnd - 1] === '\n'
      ? selectionEnd - 1
      : selectionEnd
  const nextNewline = value.indexOf('\n', endSearchFrom)
  const blockEnd = Math.max(blockStart, nextNewline === -1 ? value.length : nextNewline)
  const lines = value.slice(blockStart, blockEnd).split('\n')

  let firstLineDelta = 0
  let totalDelta = 0
  const nextLines = lines.map((line, index) => {
    if (outdent) {
      let removed = 0
      if (line.startsWith('  ')) removed = 2
      else if (line.startsWith('\t') || line.startsWith(' ')) removed = 1
      if (index === 0) firstLineDelta = -removed
      totalDelta -= removed
      return line.slice(removed)
    }
    if (index === 0) firstLineDelta = 2
    totalDelta += 2
    return `  ${line}`
  })

  const nextValue = value.slice(0, blockStart) + nextLines.join('\n') + value.slice(blockEnd)
  const nextStart = Math.max(blockStart, selectionStart + firstLineDelta)
  const nextEnd = Math.max(nextStart, selectionEnd + totalDelta)
  return { value: nextValue, selectionStart: nextStart, selectionEnd: nextEnd }
}

/**
 * Pure Markdown textarea keyboard ergonomics:
 * - Guards IME composition (`isComposing`) to avoid interfering with CJK candidate selection.
 * - Handles `Cmd/Ctrl + B/I/E` inline formatting wrap/unwrap.
 * - Handles `Enter` list continuation (`- `, `* `, `+ `, `1. `, `- [ ] `) and empty-item exit.
 * - Handles `Tab` / `Shift+Tab` indentation only on list lines or multi-line selections so
 *   single-line prose never traps keyboard focus.
 */
export function applyMarkdownTextareaShortcut(
  input: MarkdownShortcutInput,
): MarkdownShortcutResult | null {
  if (input.isComposing) return null
  const { value, selectionStart, selectionEnd, key, shiftKey, metaKey, ctrlKey, altKey } = input

  if ((metaKey || ctrlKey) && !altKey && !shiftKey) {
    const lower = key.toLowerCase()
    if (lower === 'b') return toggleInlineWrapper(value, selectionStart, selectionEnd, '**')
    if (lower === 'i') return toggleInlineWrapper(value, selectionStart, selectionEnd, '*')
    if (lower === 'e') return toggleInlineWrapper(value, selectionStart, selectionEnd, '`')
    return null
  }

  const lineStart = selectionStart === 0 ? 0 : value.lastIndexOf('\n', selectionStart - 1) + 1
  const lineEndIdx = value.indexOf('\n', selectionStart)
  const lineEnd = lineEndIdx === -1 ? value.length : lineEndIdx
  const currentLine = value.slice(lineStart, lineEnd)

  if (
    key === 'Enter' &&
    !shiftKey &&
    !metaKey &&
    !ctrlKey &&
    !altKey &&
    selectionStart === selectionEnd
  ) {
    const ulMatch = UNORDERED_LIST_LINE_RE.exec(currentLine)
    if (ulMatch) {
      const [, indent = '', bullet = '-', task = '', space = ' ', body = ''] = ulMatch
      const prefixLen = indent.length + bullet.length + task.length + space.length
      if (selectionStart < lineStart + prefixLen) return null
      if (!body.trim() && selectionStart === lineEnd) {
        return {
          value: value.slice(0, lineStart) + value.slice(lineEnd),
          selectionStart: lineStart,
          selectionEnd: lineStart,
        }
      }
      const nextTask = task ? ' [ ]' : ''
      const inserted = `\n${indent}${bullet}${nextTask}${space}`
      return {
        value: value.slice(0, selectionStart) + inserted + value.slice(selectionEnd),
        selectionStart: selectionStart + inserted.length,
        selectionEnd: selectionStart + inserted.length,
      }
    }

    const olMatch = ORDERED_LIST_LINE_RE.exec(currentLine)
    if (olMatch) {
      const [, indent = '', numText = '1', space = ' ', body = ''] = olMatch
      const prefixLen = indent.length + numText.length + 1 + space.length
      if (selectionStart < lineStart + prefixLen) return null
      if (!body.trim() && selectionStart === lineEnd) {
        return {
          value: value.slice(0, lineStart) + value.slice(lineEnd),
          selectionStart: lineStart,
          selectionEnd: lineStart,
        }
      }
      const nextNum = Number(numText) + 1
      const inserted = `\n${indent}${nextNum}.${space}`
      return {
        value: value.slice(0, selectionStart) + inserted + value.slice(selectionEnd),
        selectionStart: selectionStart + inserted.length,
        selectionEnd: selectionStart + inserted.length,
      }
    }
    return null
  }

  if (key === 'Tab' && !metaKey && !ctrlKey && !altKey) {
    const isMultiLine = value.slice(selectionStart, selectionEnd).includes('\n')
    const isListLine = ANY_LIST_PREFIX_RE.test(currentLine)
    if (!isMultiLine && !isListLine) return null
    return applyListOrBlockIndent(value, selectionStart, selectionEnd, shiftKey)
  }

  return null
}

export function LeadInstructionsWritePreviewToggle({
  mode,
  canPreview,
  disabled = false,
  onChange,
}: {
  mode: LeadInstructionsViewMode
  canPreview: boolean
  disabled?: boolean | undefined
  onChange: (next: LeadInstructionsViewMode) => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <fieldset
      aria-label={t('session_settings.lead_instructions_label')}
      className="m-0 inline-flex items-center rounded-control border border-border bg-surface-muted p-0.5"
    >
      <button
        type="button"
        data-pact-lead-instructions-mode="write"
        aria-pressed={mode === 'write'}
        disabled={disabled}
        className={`rounded-md px-2 py-0.5 text-caption font-medium leading-tight transition-colors ${
          mode === 'write'
            ? 'bg-surface-raised text-primary shadow-xs'
            : 'text-secondary hover:text-primary'
        } disabled:cursor-not-allowed disabled:opacity-45`}
        onClick={() => onChange('write')}
      >
        {t('session_settings.lead_instructions_write_tab')}
      </button>
      <button
        type="button"
        data-pact-lead-instructions-mode="preview"
        aria-pressed={mode === 'preview'}
        disabled={disabled || !canPreview}
        className={`rounded-md px-2 py-0.5 text-caption font-medium leading-tight transition-colors ${
          mode === 'preview'
            ? 'bg-surface-raised text-primary shadow-xs'
            : 'text-secondary hover:text-primary'
        } disabled:cursor-not-allowed disabled:opacity-45`}
        onClick={() => onChange('preview')}
      >
        {t('session_settings.lead_instructions_preview_tab')}
      </button>
    </fieldset>
  )
}

const SAFE_PREVIEW_COMPONENTS: Components = {
  h1: ({ children }) => (
    <h1 className="mt-2.5 mb-1 text-body font-semibold leading-snug text-primary first:mt-0">
      {children}
    </h1>
  ),
  h2: ({ children }) => (
    <h2 className="mt-2.5 mb-1 text-body font-semibold leading-snug text-primary first:mt-0">
      {children}
    </h2>
  ),
  h3: ({ children }) => (
    <h3 className="mt-2 mb-1 text-caption font-semibold leading-snug text-primary first:mt-0">
      {children}
    </h3>
  ),
  h4: ({ children }) => (
    <h4 className="mt-2 mb-0.5 text-caption font-semibold leading-snug text-primary first:mt-0">
      {children}
    </h4>
  ),
  p: ({ children }) => (
    <p className="my-1.5 text-caption leading-relaxed first:mt-0 last:mb-0">{children}</p>
  ),
  ul: ({ children }) => (
    <ul className="my-1.5 list-disc space-y-0.5 pl-5 text-caption leading-relaxed first:mt-0 last:mb-0">
      {children}
    </ul>
  ),
  ol: ({ children }) => (
    <ol className="my-1.5 list-decimal space-y-0.5 pl-5 text-caption leading-relaxed first:mt-0 last:mb-0">
      {children}
    </ol>
  ),
  li: ({ children }) => (
    <li className="leading-relaxed [&>input]:mr-1.5 [&>input]:align-middle">{children}</li>
  ),
  blockquote: ({ children }) => (
    <blockquote className="my-1.5 border-l border-border-strong pl-2.5 text-caption text-secondary first:mt-0 last:mb-0">
      {children}
    </blockquote>
  ),
  strong: ({ children }) => <strong className="font-semibold text-primary">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  pre: ({ children }) => (
    <pre className="my-1.5 whitespace-pre-wrap [overflow-wrap:anywhere] rounded-[7px] border border-code-border bg-code-block-surface px-2.5 py-2 font-mono text-caption leading-relaxed text-code-foreground first:mt-0 last:mb-0 [&_code]:border-0 [&_code]:bg-transparent [&_code]:p-0">
      {children}
    </pre>
  ),
  code: ({ children }) => (
    <code className="rounded border border-code-border bg-code-surface px-1 py-0.5 font-mono text-caption text-code-foreground [overflow-wrap:anywhere]">
      {children}
    </code>
  ),
  hr: () => <hr className="my-2 border-0 border-t border-border" />,
  table: ({ children }) => (
    <div className="my-1.5 overflow-x-auto first:mt-0 last:mb-0">
      <table className="w-full border-collapse text-caption">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-surface-muted">{children}</thead>,
  th: ({ children }) => (
    <th className="border border-border px-2 py-1 text-left font-semibold text-primary">
      {children}
    </th>
  ),
  td: ({ children }) => <td className="border border-border px-2 py-1 text-left">{children}</td>,
  a: ({ href, children }) => {
    const isSafeHttp = typeof href === 'string' && SAFE_EXTERNAL_HREF_RE.test(href.trim())
    if (!isSafeHttp) {
      return <span className="text-secondary">{children}</span>
    }
    return (
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        className="font-medium text-status-info-foreground underline decoration-status-info/40 underline-offset-4 [overflow-wrap:anywhere] hover:decoration-status-info"
      >
        {children}
      </a>
    )
  },
  img: ({ alt }) => (
    <span className="inline-block rounded border border-border bg-surface-muted px-1.5 py-0.5 font-mono text-caption text-tertiary">
      {alt ? `[image: ${alt}]` : '[image]'}
    </span>
  ),
}

export function LeadInstructionsMarkdownPreview({
  content,
  contentBytes,
  readOnlyTone = false,
  className = '',
  testAttr,
}: {
  content: string
  contentBytes: number
  readOnlyTone?: boolean | undefined
  className?: string | undefined
  testAttr: 'preview' | 'readonly'
}): React.JSX.Element {
  const { t } = useI18n()
  const surfaceClasses = readOnlyTone
    ? 'bg-surface-muted text-secondary'
    : 'bg-surface-raised text-primary'

  const dataAttrs =
    testAttr === 'readonly'
      ? { 'data-pact-lead-instructions-readonly': '' }
      : { 'data-pact-lead-instructions-preview': '' }

  if (contentBytes > LEAD_INSTRUCTIONS_PREVIEW_MAX_BYTES) {
    return (
      <div
        {...dataAttrs}
        className={`w-full overflow-y-auto rounded-[7px] border border-border px-2.5 py-2 ${surfaceClasses} ${className}`}
      >
        <p className="mb-1.5 text-caption text-status-warning-foreground">
          {t('session_settings.lead_instructions_preview_large_fallback')}
        </p>
        <pre className="m-0 whitespace-pre-wrap break-words font-mono text-caption leading-relaxed">
          {content}
        </pre>
      </div>
    )
  }

  return (
    <div
      {...dataAttrs}
      className={`w-full overflow-y-auto break-words rounded-[7px] border border-border px-2.5 py-2 font-sans ${surfaceClasses} ${className}`}
    >
      <Markdown remarkPlugins={[remarkGfm]} components={SAFE_PREVIEW_COMPONENTS}>
        {content}
      </Markdown>
    </div>
  )
}

export function LeadInstructionsTextarea({
  id,
  ariaLabel,
  value,
  placeholder,
  disabled,
  overLimit,
  rows,
  subview = false,
  onChange,
}: {
  id: string
  ariaLabel?: string | undefined
  value: string
  placeholder: string
  disabled: boolean
  overLimit: boolean
  rows?: number | undefined
  subview?: boolean | undefined
  onChange: (nextValue: string) => void
}): React.JSX.Element {
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const pendingSelectionRef = useRef<{ value: string; start: number; end: number } | null>(null)

  useLayoutEffect(() => {
    const pending = pendingSelectionRef.current
    if (!pending) return
    pendingSelectionRef.current = null
    if (pending.value !== value) return
    const element = textareaRef.current
    if (element && document.activeElement === element) {
      element.setSelectionRange(pending.start, pending.end)
    }
  }, [value])

  const layoutClasses = subview ? 'min-h-[260px] flex-1 resize-none' : 'resize-y'
  const borderClasses = overLimit
    ? 'border-danger focus:border-danger focus:ring-2 focus:ring-danger/20'
    : 'border-border hover:border-border-strong focus:border-focus focus:ring-2 focus:ring-accent-soft'

  return (
    <textarea
      ref={textareaRef}
      id={id}
      rows={rows}
      aria-label={ariaLabel}
      aria-invalid={overLimit || undefined}
      className={`w-full rounded-[7px] border bg-surface-raised px-2.5 py-2 font-mono text-caption leading-relaxed text-primary placeholder:font-sans placeholder:text-tertiary outline-none transition-colors disabled:cursor-not-allowed disabled:hover:border-border disabled:bg-surface-muted disabled:opacity-65 ${layoutClasses} ${borderClasses}`}
      value={value}
      placeholder={placeholder}
      disabled={disabled}
      onKeyDown={(event) => {
        if (disabled) return
        const target = event.currentTarget
        const edited = applyMarkdownTextareaShortcut({
          value: target.value,
          selectionStart: target.selectionStart,
          selectionEnd: target.selectionEnd,
          key: event.key,
          shiftKey: event.shiftKey,
          metaKey: event.metaKey,
          ctrlKey: event.ctrlKey,
          altKey: event.altKey,
          isComposing: event.nativeEvent.isComposing,
        })
        if (!edited) return
        event.preventDefault()
        pendingSelectionRef.current = {
          value: edited.value,
          start: edited.selectionStart,
          end: edited.selectionEnd,
        }
        onChange(edited.value)
      }}
      onChange={(event) => onChange(event.target.value)}
    />
  )
}
