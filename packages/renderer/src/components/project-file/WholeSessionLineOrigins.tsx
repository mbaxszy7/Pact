import type * as monaco from 'monaco-editor/editor/editor.api.js'

import { ArrowUpRight, X } from 'lucide-react'
import { useEffect, useMemo, useRef } from 'react'

import type { I18nRuntime } from '@pact/i18n'

import {
  agentDisplayName,
  type SessionLineOriginBlock,
  type SessionLineOrigins,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'

const COMPACT_WIDTH_PX = 448 // 28rem
const POPOVER_WIDTH_PX = 304 // w-76 (19rem)
const POPOVER_ESTIMATED_HEIGHT_PX = 156
const POPOVER_EDGE_INSET_PX = 12
const POPOVER_LINE_OFFSET_PX = 26
const HOVER_OPEN_DELAY_MS = 140
// Matches monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS (pinned by unit test).
export const MONACO_GUTTER_LINE_NUMBERS_TARGET = 3

export interface ActiveOriginPopover {
  readonly block: SessionLineOriginBlock
  readonly anchorLine?: number | undefined
  readonly top: number
  readonly left?: number | undefined
  readonly pinned: boolean
}

export function findLineOriginBlock(
  blocks: readonly SessionLineOriginBlock[],
  lineNumber: number,
): SessionLineOriginBlock | undefined {
  let low = 0
  let high = blocks.length - 1
  while (low <= high) {
    const mid = (low + high) >> 1
    const block = blocks[mid]!
    if (lineNumber < block.startLine) {
      high = mid - 1
    } else if (lineNumber > block.endLine) {
      low = mid + 1
    } else {
      return block
    }
  }
  return undefined
}

export function computeLineOriginMinChars(lineCount: number, compact: boolean): number {
  const digits = Math.max(4, String(Math.max(1, lineCount)).length)
  return compact ? 2 + digits : 5 + 1 + digits
}

export function formatOriginGutterClock(
  iso: string,
  formatters: I18nRuntime['formatters'],
): string {
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return '—'
  return formatters.formatTime(parsed, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
}

export function formatLineOriginGutterNumber(
  lineNumber: number,
  startBlock: SessionLineOriginBlock | undefined,
  compact: boolean,
  formatters: I18nRuntime['formatters'],
): string {
  if (!startBlock) return String(lineNumber)
  if (startBlock.origin.kind === 'recorded_step') {
    if (compact) return `· ${lineNumber}`
    return `${formatOriginGutterClock(startBlock.origin.timestampIso, formatters)} ${lineNumber}`
  }
  if (startBlock.origin.kind === 'external_or_unrecorded') {
    return `? ${lineNumber}`
  }
  return String(lineNumber)
}

function resolveOriginPrompt(
  origin: Extract<SessionLineOriginBlock['origin'], { kind: 'recorded_step' }>,
  t: I18nRuntime['t'],
): string {
  if (origin.promptSummary.length > 0) return origin.promptSummary
  if (origin.promptKind === 'image') return t('changes.range.prompt_image')
  if (origin.promptKind === 'terminal') return t('changes.range.prompt_terminal')
  if (origin.promptKind === 'conversation') return t('changes.range.prompt_conversation')
  return t('changes.range.prompt_empty')
}

export function useMonacoLineOrigins({
  editor,
  origins,
  active,
  onOpenPopover,
  onDismissHoverPopover,
  onRepositionPopover,
}: {
  editor: monaco.editor.ICodeEditor | undefined
  origins: SessionLineOrigins | undefined
  active: boolean
  onOpenPopover: (next: ActiveOriginPopover) => void
  onDismissHoverPopover: () => void
  onRepositionPopover?:
    | ((resolve: (anchorLine: number) => { top: number; left: number }) => void)
    | undefined
}): void {
  const { formatters } = useI18n()
  const onOpenRef = useRef(onOpenPopover)
  const onDismissRef = useRef(onDismissHoverPopover)
  const onRepositionRef = useRef(onRepositionPopover)
  useEffect(() => {
    onOpenRef.current = onOpenPopover
    onDismissRef.current = onDismissHoverPopover
    onRepositionRef.current = onRepositionPopover
  }, [onOpenPopover, onDismissHoverPopover, onRepositionPopover])

  const startLineMap = useMemo(() => {
    const map = new Map<number, SessionLineOriginBlock>()
    if (!origins) return map
    for (const block of origins.blocks) {
      map.set(block.startLine, block)
    }
    return map
  }, [origins])

  useEffect(() => {
    if (
      !editor ||
      !active ||
      !origins ||
      origins.completeness === 'unavailable' ||
      origins.blocks.length === 0
    ) {
      return undefined
    }

    const rawOptions = editor.getRawOptions()
    const previousLineNumbers = rawOptions.lineNumbers ?? 'on'
    const previousLineNumbersMinChars = rawOptions.lineNumbersMinChars ?? 4
    const previousSelectOnLineNumbers = rawOptions.selectOnLineNumbers ?? true

    const applyGutterOptions = (): void => {
      const width = editor.getLayoutInfo().width
      const compact = width > 0 && width < COMPACT_WIDTH_PX
      editor.updateOptions({
        lineNumbers: (lineNumber: number) =>
          formatLineOriginGutterNumber(
            lineNumber,
            startLineMap.get(lineNumber),
            compact,
            formatters,
          ),
        lineNumbersMinChars: computeLineOriginMinChars(origins.lineCount, compact),
        selectOnLineNumbers: false,
      })
    }

    applyGutterOptions()

    let hoverTimer: number | undefined
    const clearHoverTimer = (): void => {
      if (hoverTimer !== undefined) {
        window.clearTimeout(hoverTimer)
        hoverTimer = undefined
      }
    }

    const resolveTop = (lineNumber: number): number => {
      const lineTop = editor.getTopForLineNumber(lineNumber) - editor.getScrollTop()
      const viewportHeight = editor.getLayoutInfo().height
      const maxTop = Math.max(POPOVER_EDGE_INSET_PX, viewportHeight - POPOVER_ESTIMATED_HEIGHT_PX)
      const belowTop = lineTop + POPOVER_LINE_OFFSET_PX
      const preferredTop =
        belowTop <= maxTop
          ? belowTop
          : Math.max(POPOVER_EDGE_INSET_PX, lineTop - POPOVER_ESTIMATED_HEIGHT_PX)
      return Math.max(POPOVER_EDGE_INSET_PX, Math.min(preferredTop, maxTop))
    }

    const resolveLeft = (): number => {
      const editorDom = editor.getDomNode?.()
      const container = editorDom?.closest<HTMLElement>('.relative') ?? editorDom?.parentElement
      if (!editorDom || !container) return POPOVER_EDGE_INSET_PX
      const editorRect = editorDom.getBoundingClientRect()
      const containerRect = container.getBoundingClientRect()
      const rawLeft = Math.max(
        POPOVER_EDGE_INSET_PX,
        Math.round(editorRect.left - containerRect.left) + POPOVER_EDGE_INSET_PX,
      )
      const maxLeft = Math.max(
        POPOVER_EDGE_INSET_PX,
        container.clientWidth - POPOVER_WIDTH_PX - POPOVER_EDGE_INSET_PX,
      )
      return Math.min(rawLeft, maxLeft)
    }

    const isGutterTarget = (type: number): boolean => type === MONACO_GUTTER_LINE_NUMBERS_TARGET

    const mouseDownDisposable = editor.onMouseDown((event) => {
      if (!isGutterTarget(event.target.type)) return
      const lineNumber = event.target.position?.lineNumber
      if (!lineNumber) return
      const block = findLineOriginBlock(origins.blocks, lineNumber)
      if (!block) return
      clearHoverTimer()
      const existingSelection = editor.getSelection?.()
      if (existingSelection && !existingSelection.isEmpty()) {
        editor.setPosition?.({ lineNumber, column: 1 })
      }
      onOpenRef.current({
        block,
        anchorLine: lineNumber,
        top: resolveTop(lineNumber),
        left: resolveLeft(),
        pinned: true,
      })
    })

    const mouseMoveDisposable = editor.onMouseMove((event) => {
      clearHoverTimer()
      if (!isGutterTarget(event.target.type)) {
        onDismissRef.current()
        return
      }
      const lineNumber = event.target.position?.lineNumber
      if (!lineNumber) return
      const block = findLineOriginBlock(origins.blocks, lineNumber)
      if (!block) return
      hoverTimer = window.setTimeout(() => {
        hoverTimer = undefined
        onOpenRef.current({
          block,
          anchorLine: lineNumber,
          top: resolveTop(lineNumber),
          left: resolveLeft(),
          pinned: false,
        })
      }, HOVER_OPEN_DELAY_MS)
    })

    const mouseLeaveDisposable = editor.onMouseLeave(() => {
      clearHoverTimer()
      onDismissRef.current()
    })

    const scrollDisposable = editor.onDidScrollChange(() => {
      clearHoverTimer()
      onDismissRef.current()
    })

    const layoutDisposable = editor.onDidLayoutChange(() => {
      applyGutterOptions()
      onRepositionRef.current?.((anchorLine) => ({
        top: resolveTop(anchorLine),
        left: resolveLeft(),
      }))
    })

    return () => {
      clearHoverTimer()
      mouseDownDisposable.dispose()
      mouseMoveDisposable.dispose()
      mouseLeaveDisposable.dispose()
      scrollDisposable.dispose()
      layoutDisposable.dispose()
      try {
        editor.updateOptions({
          lineNumbers: previousLineNumbers,
          lineNumbersMinChars: previousLineNumbersMinChars,
          selectOnLineNumbers: previousSelectOnLineNumbers,
        })
      } catch {
        // Editor may already be disposed during rapid mode switches.
      }
    }
  }, [active, editor, formatters, origins, startLineMap])
}

export function LineOriginPopoverCard({
  popover,
  completeness,
  onClose,
  onJumpToMessage,
}: {
  popover: ActiveOriginPopover
  completeness: SessionLineOrigins['completeness']
  onClose: () => void
  onJumpToMessage?: ((userMessageId: string) => void) | undefined
}): React.JSX.Element {
  const { t, formatters } = useI18n()
  const { block } = popover
  const { origin } = block
  const spanLabel =
    block.startLine === block.endLine
      ? t('changes.origins.line_single', { line: block.startLine })
      : t('changes.origins.line_span', { start: block.startLine, end: block.endLine })

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [onClose])

  return (
    <section
      aria-label={t('changes.origins.popover_aria')}
      data-pact-line-origin-popover
      style={{ top: `${popover.top}px`, left: `${popover.left ?? POPOVER_EDGE_INSET_PX}px` }}
      className="absolute z-20 w-76 max-w-[calc(100%-1.5rem)] rounded-xl border border-border bg-surface-raised p-3 text-caption shadow-popover"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          {origin.kind === 'recorded_step' ? (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-tertiary">
              <span className="font-medium text-primary">
                {origin.roleDisplayName || agentDisplayName(origin.agentId)}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                {formatters.formatDateTime(origin.timestampIso)}
              </span>
            </div>
          ) : (
            <div className="font-medium text-primary">
              {origin.kind === 'external_or_unrecorded'
                ? t('changes.origins.external_title')
                : origin.kind === 'before_retained_window'
                  ? t('changes.origins.before_window_title')
                  : t('changes.origins.unknown_title')}
            </div>
          )}
        </div>
        <button
          type="button"
          aria-label={t('common.close')}
          onClick={onClose}
          className="pact-pressable -mt-0.5 -mr-1 grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-secondary hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
        >
          <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
        </button>
      </div>

      <p className="mt-1.5 line-clamp-3 leading-relaxed text-secondary">
        {origin.kind === 'recorded_step'
          ? resolveOriginPrompt(origin, t)
          : origin.kind === 'external_or_unrecorded'
            ? t('changes.origins.external_desc')
            : origin.kind === 'before_retained_window'
              ? t('changes.origins.before_window_desc')
              : t('changes.origins.unknown_desc')}
      </p>

      <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-border/70 pt-2 text-[11px] text-tertiary">
        <span className="flex items-center gap-1.5 font-mono tabular-nums">
          <span>{spanLabel}</span>
          {completeness === 'partial' ? (
            <span className="rounded bg-surface-muted px-1.5 py-0.5 font-sans text-[10px] text-secondary">
              {t('changes.origins.partial_badge')}
            </span>
          ) : null}
        </span>
        {origin.kind === 'recorded_step' && onJumpToMessage ? (
          <button
            type="button"
            data-pact-line-origin-jump
            onClick={() => {
              onJumpToMessage(origin.userMessageId)
              onClose()
            }}
            className="pact-pressable inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 font-medium text-primary hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-focus"
          >
            <span>{t('changes.origins.jump_to_message')}</span>
            <ArrowUpRight aria-hidden="true" className="size-3" strokeWidth={1.8} />
          </button>
        ) : null}
      </div>
    </section>
  )
}
